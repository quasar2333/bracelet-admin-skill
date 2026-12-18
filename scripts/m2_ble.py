"""One local Windows adapter. Never accepts commands, addresses or keys from the network."""
import asyncio
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

CAMPUS = timezone(timedelta(hours=8))
SERVICE, NOTIFY, WRITE = [
    f"f008000{i}-0451-4000-b000-000000000000" for i in (1, 2, 3)
]


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def targets(ids):
    require(isinstance(ids, list) and 1 <= len(ids) <= 30, 'targets')
    for item in ids:
        require(isinstance(item, str) and re.fullmatch('[A-F0-9]{12}', item)
                and item not in ('0'*12, 'F'*12), 'address')
    require(len(ids) == len(set(ids)), 'duplicate')
    return ids


class Observations:
    """Merge split advertisements only within one short scan and one Windows address."""
    def __init__(self, ids):
        self.ids = ids
        self.candidates = {}
        self.any_ble = False
        self.any_m2 = False
        self.any_vendor = False

    def add(self, device, ad):
        if getattr(ad, 'rssi', 0) == -127:
            return
        self.any_ble = True
        address = device.address.replace(':','').replace('-','').upper()
        name = (ad.local_name or '').strip().strip('\0').upper()
        vendor = ad.manufacturer_data.get(0xF8F8, b'')
        reverse = vendor[::-1].hex().upper()
        direct = vendor.hex().upper()
        fee7 = any(str(u).lower() in ('fee7', '0000fee7-0000-1000-8000-00805f9b34fb')
                   for u in (ad.service_uuids or []))
        self.any_m2 |= name == 'M2'
        self.any_vendor |= bool(vendor)
        if not (address in self.candidates or address in self.ids or reverse in self.ids
                or direct in self.ids or name == 'M2'):
            return
        row = self.candidates.setdefault(address, {
            'device':device,'names':set(),'vendor':set(),'fee7':False
        })
        if name:
            row['names'].add(name)
        if vendor:
            row['vendor'].add(vendor)
        row['fee7'] |= fee7

    def result(self):
        hits, reasons = {}, {}
        for key in self.ids:
            evidence = []
            for address, row in self.candidates.items():
                system = address == key
                reverse = bytes.fromhex(key)[::-1] in row['vendor']
                direct = bytes.fromhex(key) in row['vendor']
                named = row['names'] == {'M2'}
                if not (system or reverse or direct):
                    continue
                if len(row['vendor']) > 1 or (address in self.ids and not system):
                    reason = 'conflict'
                elif reverse and named:
                    reason = 'manufacturer_and_name'
                elif system and reverse and not row['names'] and row['fee7']:
                    reason = 'manufacturer_address_service'
                elif system and named and row['fee7'] and (direct or not row['vendor']):
                    reason = 'address_name_service'
                elif reverse:
                    reason = 'manufacturer_only'
                elif direct:
                    reason = 'different_byte_order'
                else:
                    reason = 'address_only'
                evidence.append((reason,row['device']))
            if len(evidence)>1:
                reasons[key]='ambiguous'
            elif evidence:
                reason,device=evidence[0]
                reasons[key]=reason
                if reason in ('manufacturer_and_name','manufacturer_address_service','address_name_service'):
                    hits[key]=device
            else:
                reasons[key]='not_observed'
        return hits, {'radio':self.any_ble, 'm2Name':self.any_m2, 'f8f8':self.any_vendor,
                      'reasons':[reasons[k] for k in self.ids]}


def payload(buf):
    try:
        return bytes(buf)
    except (TypeError, BufferError):
        from winrt.windows.storage.streams import DataReader
        reader = DataReader.from_buffer(buf)
        data = bytearray(reader.unconsumed_buffer_length)
        reader.read_bytes(data)
        return bytes(data)


def fields(ad):
    """Read only M2 identity fields. Some projections fail to materialize typed vectors."""
    try:
        return (ad.local_name,
                [payload(m.data) for m in ad.manufacturer_data if m.company_id == 0xF8F8],
                list(ad.service_uuids))
    except Exception:
        name, vendors, services = '', [], []
        for section in ad.data_sections:
            tag = section.data_type
            if tag not in (2, 3, 8, 9, 255):
                continue
            data = payload(section.data)
            if tag in (2, 3):
                services.extend(data[i:i+2][::-1].hex() for i in range(0,len(data)-1,2))
            elif tag in (8, 9):
                text = data.decode('utf-8')
                require(not name or name == text, 'conflicting_names')
                name = text
            elif data[:2] == b'\xf8\xf8':
                vendors.append(data[2:])
        return name, vendors, services


class WindowsScan:
    """Separate WinRT event delivery from parsing. Keep unrelated devices out of diagnostics."""
    def __init__(self, ids):
        self.batch = Observations(ids)
        self.received = False
        self.failed = None
        self.invalid = set()
        self.types = {}

    def event(self, event):
        self.received = True
        address = None
        try:
            if event.raw_signal_strength_in_dbm == -127:
                return
            address = event.bluetooth_address.to_bytes(6, 'big').hex().upper()
            name, values, services = fields(event.advertisement)
            require(all(len(v) == 6 for v in values), 'vendor_length')
            kind = {0:'public', 1:'random'}.get(getattr(event, 'bluetooth_address_type', None))
            device = SimpleNamespace(address=address)
            for value in values or [b'']:
                self.batch.add(device, SimpleNamespace(local_name=name,
                    manufacturer_data={0xF8F8:value}, service_uuids=services))
            if address in self.batch.candidates and kind:
                if self.types.setdefault(address, kind) != kind:
                    self.invalid.add(address)
        except Exception as exc:
            if address:
                self.invalid.add(address)
            self.failed = type(exc).__name__

    def result(self, stopped=None):
        hits, info = self.batch.result()
        if stopped:
            state = 'interrupted'
        elif not self.received:
            state = 'no_events'
        elif self.failed:
            state = 'partial' if info['radio'] else 'decode_failed'
        else:
            state = 'ok' if info['radio'] else 'out_of_range'
        info['windows'] = {'state':state, 'error':stopped or self.failed}
        for i, key in enumerate(self.batch.ids):
            if stopped or (key in hits and hits[key].address in self.invalid):
                hits.pop(key, None)
                info['reasons'][i] = 'interrupted' if stopped else 'conflict'
        # Preserve input order. Never disclose alternate radio addresses or unrelated devices.
        info['links'] = [
            {'sameAddress': hits[key].address == key,
             'addressType': self.types.get(key) if hits[key].address == key else None}
            if key in hits else None for key in self.batch.ids
        ]
        return hits, info


async def watch(watcher, ids, duration=16):
    scan = WindowsScan(ids)
    loop = asyncio.get_running_loop()
    ended = asyncio.Event()
    failure = None

    def finish(args):
        nonlocal failure
        if args.error:
            failure = args.error.name
        ended.set()

    received = watcher.add_received(lambda _, e: loop.call_soon_threadsafe(scan.event, e))
    stopped = watcher.add_stopped(lambda _, e: loop.call_soon_threadsafe(finish, e))
    try:
        watcher.start()
        try:
            await asyncio.wait_for(ended.wait(), duration)
            failure = failure or 'EARLY_STOP'
        except TimeoutError:
            if watcher.status.name != 'STARTED':
                failure = watcher.status.name
    finally:
        try:
            if watcher.status.name in ('CREATED', 'STARTED'):
                watcher.stop()
            if watcher.status.name == 'STOPPING':
                await asyncio.wait_for(ended.wait(), 3)
            await asyncio.sleep(0)
            if watcher.status.name != 'STOPPED':
                failure = failure or watcher.status.name
        finally:
            watcher.remove_received(received)
            watcher.remove_stopped(stopped)
    hits, info = scan.result(failure)
    return hits, info, scan.types


async def observe(ids):
    from bleak.backends.winrt.util import assert_mta
    from winrt.windows.devices.bluetooth import BluetoothAdapter
    from winrt.windows.devices.bluetooth.advertisement import (
        BluetoothLEAdvertisementWatcher, BluetoothLEScanningMode)
    from winrt.windows.devices.radios import RadioState
    await assert_mta()
    adapter = await BluetoothAdapter.get_default_async()
    require(adapter is not None, 'no_adapter')
    require(adapter.is_central_role_supported, 'no_ble_central')
    radio = await adapter.get_radio_async()
    require(radio is not None and radio.state == RadioState.ON, 'radio_off')
    # M2 uses legacy advertising. Do not opt in to extended scanning on the driver.
    watcher = BluetoothLEAdvertisementWatcher()
    watcher.scanning_mode = BluetoothLEScanningMode.ACTIVE
    return await watch(watcher, ids)


def clock_packet(now):
    t = now.astimezone(CAMPUS)
    require(t.weekday() < 5 and '07:30:00' <= t.strftime('%H:%M:%S') <= '17:30:00', 'time')
    return bytes([161, 0, 0, 0, t.year >> 8, t.year & 255, t.month, t.day,
                  t.hour, t.minute, t.second, 0, 1, 32]) + bytes(6)


FIRMWARES = {'01.63.01.00-7466':(7466,bytes.fromhex('01630100')),
             '00.63.02.00-7432':(7432,bytes.fromhex('00630200'))}


def verify(frame, key, expected):
    require(len(frame) == 20 and frame[0] == 0xA1 and frame[3] in (1, 6), 'auth')
    require(frame[12:18][::-1].hex().upper() == key, 'identity')
    actual = (int.from_bytes(frame[4:6], 'big'), bytes(frame[6:10]))
    require(FIRMWARES.get(expected) == actual, 'version')


def sample(battery, steps):
    require(len(battery) == 20 and battery[0] == 160
            and battery[5] == 1 and battery[6] <= 100, 'battery')
    require(len(steps) == 20 and steps[:2] == b'\xd8\x00', 'day')
    total = int.from_bytes(steps[2:6], 'little')
    require(total < 2**31, 'steps')
    return {'steps': total, 'battery': battery[6]}


def one(items, uuid):
    hits = [item for item in items if item.uuid.lower() == uuid]
    require(len(hits) == 1, 'gatt')
    return hits[0]


async def read(client, key, now=lambda: datetime.now(timezone.utc), *, firmware='01.63.01.00-7466'):
    require(firmware in FIRMWARES, 'version')
    inbox = asyncio.Queue(maxsize=64)

    def receive(_, data):
        if not inbox.full():
            inbox.put_nowait(bytes(data))

    async def exchange(payload):
        while not inbox.empty():
            inbox.get_nowait()
        async with asyncio.timeout(9):
            await client.write_gatt_char(tx, payload, response=True)
            while True:
                reply = await inbox.get()
                if reply[:1] == payload[:1]:
                    return reply

    stage = 'connect'
    failure = None
    try:
        await asyncio.wait_for(client.connect(), 22)
        stage = 'services'
        svc = one(client.services, SERVICE)
        tx = one(svc.characteristics, WRITE)
        rx = one(svc.characteristics, NOTIFY)
        require('write' in tx.properties and 'notify' in rx.properties, 'gatt')
        stage = 'subscribe'
        await asyncio.wait_for(client.start_notify(rx, receive), 7)
        stage = 'clock'
        auth = await exchange(clock_packet(now()))
        stage = 'identity'
        verify(auth, key, firmware)
        stage = 'battery'
        battery = await exchange(bytes([0xA0]) + bytes(19))
        stage = 'steps'
        steps = await exchange(bytes([0xD8]) + bytes(19))
        stage = 'sample'
        data = sample(battery, steps)
        data.update(observed=now().isoformat(), id=key, firmware=firmware)
        stage = 'unsubscribe'
        await asyncio.wait_for(client.stop_notify(rx), 6)
    except Exception as exc:
        failure = exc
        failure.stage = stage
        raise
    finally:
        try:
            await asyncio.wait_for(client.disconnect(), 10)
            require(not client.is_connected, 'disconnect')
        except Exception as exc:
            error = ValueError('disconnect')
            error.stage = 'disconnect'
            raise error from exc
        if failure is not None:
            failure.released = True
    return dict(data, released=True)


def emit(row):
    print(json.dumps(row, allow_nan=False), flush=True)


async def main():
    require(sys.platform == 'win32', 'windows')
    from bleak import BleakClient
    from bleak.backends.device import BLEDevice
    from bleak.backends.winrt.client import BleakClientWinRT  # verify WinRT dependencies
    from bleak.backends.winrt.scanner import BleakScannerWinRT
    job = json.loads(sys.stdin.readline())
    if job == {'mode': 'check'}:
        emit({'state': 'ready'})
        return
    ids = targets(job['ids'])
    require(job['mode'] in ('nearby', 'collect'), 'mode')
    try:
        hits, diagnostic, types = await asyncio.wait_for(observe(ids), 28)
    except Exception as exc:
        exc.stage = 'scan'
        raise
    emit({'seen': [k for k in ids if k in hits], 'diagnostic':diagnostic})
    if job['mode'] != 'collect':
        return
    versions = job['firmware']
    require(isinstance(versions, list) and len(versions)==len(ids)
            and all(v in FIRMWARES for v in versions), 'version')
    for key,version in zip(ids,versions):
        if key not in hits:
            continue
        if sys.stdin.readline().strip() != 'read ' + key:
            return
        address = hits[key].address
        device = BLEDevice(bytes.fromhex(address).hex(':').upper(), 'M2', None)
        options = {'address_type':types[address]} if address in types else {}
        emit(await read(BleakClient(device, timeout=20, pair=False, winrt=options), key, firmware=version))


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except Exception as error:
        reason = str(error) if isinstance(error, ValueError) else type(error).__name__
        emit({'error': reason if re.fullmatch('[a-zA-Z_]{1,40}', reason) else 'bluetooth',
              'stage':getattr(error, 'stage', 'startup'),
              'released':getattr(error, 'released', None)})
        sys.exit(1)

"""One local Windows adapter. Never accepts commands, addresses or keys from the network."""
import asyncio
import json
import re
import sys
from datetime import datetime, timedelta, timezone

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


def select(found, ids):
    hits = {}
    for device, ad in found.values():
        value = ad.manufacturer_data.get(0xF8F8, b'')
        key = value[::-1].hex().upper()
        if key not in ids or (ad.local_name or '').upper() != 'M2':
            continue
        require(key not in hits, 'ambiguous')
        hits[key] = device
    return hits


def clock_packet(now):
    t = now.astimezone(CAMPUS)
    require(t.weekday() < 5 and '07:30:00' <= t.strftime('%H:%M:%S') <= '17:30:00', 'time')
    return bytes([161, 0, 0, 0, t.year >> 8, t.year & 255, t.month, t.day,
                  t.hour, t.minute, t.second, 0, 1, 32]) + bytes(6)


def verify(frame, key):
    require(len(frame) == 20 and frame[0] == 0xA1 and frame[3] in (1, 6), 'auth')
    require(frame[12:18][::-1].hex().upper() == key, 'identity')
    require(int.from_bytes(frame[4:6], 'big') == 7466 and
            frame[6:10] == bytes.fromhex('01630100'), 'version')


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


async def read(client, key, now=lambda: datetime.now(timezone.utc)):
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

    try:
        await asyncio.wait_for(client.connect(), 22)
        svc = one(client.services, SERVICE)
        tx = one(svc.characteristics, WRITE)
        rx = one(svc.characteristics, NOTIFY)
        require('write' in tx.properties and 'notify' in rx.properties, 'gatt')
        await asyncio.wait_for(client.start_notify(rx, receive), 7)
        auth = await exchange(clock_packet(now()))
        verify(auth, key)
        battery = await exchange(bytes([0xA0]) + bytes(19))
        steps = await exchange(bytes([0xD8]) + bytes(19))
        data = sample(battery, steps)
        data.update(observed=now().isoformat(), id=key, firmware='01.63.01.00-7466')
        await asyncio.wait_for(client.stop_notify(rx), 6)
    finally:
        try:
            await asyncio.wait_for(client.disconnect(), 10)
            require(not client.is_connected, 'disconnect')
        except Exception as exc:
            raise ValueError('disconnect') from exc
    return dict(data, released=True)


def emit(row):
    print(json.dumps(row, allow_nan=False), flush=True)


async def main():
    require(sys.platform == 'win32', 'windows')
    from bleak import BleakClient, BleakScanner
    from bleak.backends.winrt.client import BleakClientWinRT  # verify WinRT dependencies
    from bleak.backends.winrt.scanner import BleakScannerWinRT
    job = json.loads(sys.stdin.readline())
    if job == {'mode': 'check'}:
        emit({'state': 'ready'})
        return
    ids = targets(job['ids'])
    require(job['mode'] in ('nearby', 'collect'), 'mode')
    found = await asyncio.wait_for(BleakScanner.discover(timeout=10, return_adv=True), 18)
    hits = select(found, ids)
    emit({'seen': [k for k in ids if k in hits]})
    if job['mode'] != 'collect':
        return
    for key in ids:
        if key not in hits:
            continue
        if sys.stdin.readline().strip() != 'read ' + key:
            return
        emit(await read(BleakClient(hits[key], timeout=20, pair=False), key))


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except Exception as error:
        reason = str(error) if isinstance(error, ValueError) else type(error).__name__
        emit({'error': reason if re.fullmatch('[a-zA-Z_]{1,40}', reason) else 'bluetooth'})
        sys.exit(1)

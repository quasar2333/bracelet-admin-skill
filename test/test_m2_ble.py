import unittest
from datetime import datetime, timezone
from types import SimpleNamespace as Obj
from scripts import m2_ble as m

KEY = '020000000001'
NOW = datetime(2026, 11, 10, 3, 33, 22, tzinfo=timezone.utc)
AUTH = bytes.fromhex('A10000011D2A0163010000000100000000020000')
BATT = bytes.fromhex('A000000004015100') + bytes(12)
STEP = bytes.fromhex('D80034120000') + bytes(14)


class Client:
    def __init__(self):
        self.services = [Obj(uuid=m.SERVICE, characteristics=[
            Obj(uuid=m.NOTIFY, properties=['notify']), Obj(uuid=m.WRITE, properties=['write'])])]
        self.sent = []
        self.is_connected = False
        self.replies = [AUTH, BATT, STEP]

    async def connect(self):
        self.is_connected = True

    async def start_notify(self, char, callback):
        self.callback = callback

    async def stop_notify(self, char):
        pass

    async def write_gatt_char(self, tx, payload, response):
        assert response and len(payload) == 20
        self.sent.append(payload[0])
        self.callback(tx, bytes(20))
        self.callback(tx, self.replies.pop(0))

    async def disconnect(self):
        self.is_connected = False


class WindowsTest(unittest.IsolatedAsyncioTestCase):
    def test_select(self):
        def ad(name, data=b'', services=()):
            return Obj(local_name=name, manufacturer_data={0xF8F8:data},service_uuids=services)
        device=Obj(address='02:00:00:00:00:01')
        other=Obj(address='02:00:00:00:00:02')
        batch=m.Observations([KEY])
        self.assertFalse(batch.result()[1]['radio'])
        batch.add(other,ad('M2'))
        self.assertFalse(batch.result()[0])
        batch.add(device,ad(None,bytes.fromhex(KEY)[::-1]))
        self.assertFalse(batch.result()[0])
        batch.add(device,ad('M2'))
        self.assertEqual(batch.result()[0],{KEY:device})
        batch.add(other,ad('M2',bytes.fromhex(KEY)[::-1]))
        self.assertEqual(batch.result()[0],{})
        self.assertEqual(batch.result()[1]['reasons'],['ambiguous'])
        with self.assertRaises(ValueError):
            m.targets([KEY,KEY])

    def test_windows_service_and_identity(self):
        device=Obj(address='02:00:00:00:00:01')
        for name, value, wanted in [('M2',b'',True),(None,bytes.fromhex(KEY)[::-1],True),
                                    ('M2',bytes(6),False),('other',bytes.fromhex(KEY)[::-1],False),
                                    (None,b'',False)]:
            batch=m.Observations([KEY])
            batch.add(device,Obj(local_name=name, manufacturer_data={0xF8F8:value},service_uuids=['fee7']))
            self.assertEqual(KEY in batch.result()[0],wanted)

    async def test_separate_version(self):
        c=Client()
        with self.assertRaisesRegex(ValueError,'version'):
            await m.read(c,KEY,lambda:NOW,firmware='00.63.02.00-7432')
        self.assertEqual(c.sent,[161])
        c=Client()
        c.replies[0]=AUTH[:4]+(7432).to_bytes(2,'big')+bytes.fromhex('00630200')+AUTH[10:]
        row=await m.read(c,KEY,lambda:NOW,firmware='00.63.02.00-7432')
        self.assertEqual(row['firmware'],'00.63.02.00-7432')

    def test_data(self):
        self.assertEqual(m.clock_packet(NOW).hex(), 'a100000007ea0b0a0b2116000120000000000000')
        for b,s in [(bytes(20), STEP), (BATT, b'\xd8\x01'+bytes(18)),(BATT, b'\xd8\0'+b'\xff'*18)]:
            with self.assertRaises(ValueError):
                m.sample(b, s)

    async def test_read(self):
        client=Client()
        row=await m.read(client,KEY,lambda:NOW)
        self.assertEqual(client.sent,[161,160,216])
        self.assertEqual((row['steps'],row['battery'],row['released']),(4660,81,True))
        self.assertFalse(client.is_connected)

    async def test_fail(self):
        for pos in [3,5,8,12]:
            c=Client()
            data=bytearray(AUTH)
            data[pos]^=1
            c.replies[0]=data
            with self.assertRaises(ValueError):
                await m.read(c,KEY,lambda:NOW)
            self.assertFalse(c.is_connected)
            self.assertEqual(c.sent,[161])

    async def test_connection_release(self):
        c=Client()
        async def stuck():
            pass
        c.disconnect=stuck
        with self.assertRaisesRegex(ValueError, 'disconnect'):
            await m.read(c, KEY,lambda:NOW)


def packet(name='M2', data=bytes.fromhex(KEY)[::-1], kind=1, rssi=-45):
    ad = Obj(local_name=name, manufacturer_data=[Obj(data=data, company_id=0xF8F8)] if data else [],
             service_uuids=['fee7'])
    return Obj(advertisement=ad, raw_signal_strength_in_dbm=rssi,
               bluetooth_address=int(KEY,16), bluetooth_address_type=kind)


class Watcher:
    def __init__(self, *events, interrupt=False):
        self.events, self.interrupt = events, interrupt
        self.status = Obj(name='CREATED')

    def add_received(self, fn):
        self.recv = fn
        return 'rx'

    def add_stopped(self, fn):
        self.end = fn
        return 'end'

    def start(self):
        self.status.name = 'STARTED'
        for event in self.events:
            self.recv(self,event)
        if self.interrupt:
            self.status.name = 'ABORTED'
            self.end(self,Obj(error=Obj(name='RESOURCE_IN_USE')))

    def stop(self):
        self.status.name = 'STOPPED'
        self.end(self,Obj(error=0))

    def remove_received(self, token):
        assert token == 'rx'
        self.recv = None

    def remove_stopped(self, token):
        assert token == 'end'
        self.end = None


class WindowsScanTest(unittest.IsolatedAsyncioTestCase):
    async def test_scan_states_and_release(self):
        for events, state in [([], 'no_events'), ([packet(rssi=-127)], 'out_of_range'),
                              ([Obj()], 'decode_failed'), ([packet(data=None),packet(name='')], 'ok')]:
            watcher = Watcher(*events)
            hits, info, types = await m.watch(watcher,[KEY],.01)
            self.assertEqual(info['windows']['state'],state)
            self.assertEqual(watcher.status.name,'STOPPED')
            self.assertIsNone(watcher.recv)
            self.assertIsNone(watcher.end)
            self.assertEqual(KEY in hits,state == 'ok')
            if hits:
                self.assertEqual(types[KEY],'random')
                self.assertEqual(info['links'],[dict(sameAddress=True,addressType='random')])
            else:
                self.assertEqual(info['links'],[None])
            self.assertNotIn(KEY,str(info))

    async def test_early_stop_discards_candidates(self):
        w = Watcher(packet(),interrupt=True)
        hits, info, _ = await m.watch(w,[KEY],1)
        self.assertEqual(hits,{})
        self.assertEqual(info['windows'],dict(state='interrupted',error='RESOURCE_IN_USE'))
        self.assertIsNone(w.recv)

    def test_malformed_identity_and_address_type_conflict(self):
        for bad in [packet(data=b'bad'),packet(kind=0)]:
            batch=m.WindowsScan([KEY])
            batch.event(packet())
            batch.event(bad)
            self.assertFalse(batch.result()[0])
            self.assertEqual(batch.result()[1]['reasons'],['conflict'])

    def test_alias_with_matching_vendor_does_not_supply_an_address_type(self):
        event=packet()
        event.bluetooth_address=int('020000000099',16)
        batch=m.WindowsScan([KEY])
        batch.event(event)
        hits,info=batch.result()
        self.assertIn(KEY,hits)
        self.assertEqual(info['links'],[dict(sameAddress=False,addressType=None)])
        self.assertNotIn('020000000099',str(info))

    def test_raw_section_fallback(self):
        event=packet()
        event.advertisement=Obj(data_sections=[
            Obj(data_type=3,data=bytes.fromhex('e7fe')),
            Obj(data_type=255,data=bytes.fromhex('f8f8')+bytes.fromhex(KEY)[::-1])])
        batch=m.WindowsScan([KEY])
        batch.event(event)
        self.assertIn(KEY,batch.result()[0])
        self.assertEqual(batch.result()[1]['reasons'],['manufacturer_address_service'])


class LocalFailureTest(unittest.IsolatedAsyncioTestCase):
    async def test_clock_timeout_only_claims_release_after_checked_disconnect(self):
        async def timeout(*args, **kwargs):
            raise TimeoutError('no reply')
        c = Client()
        c.write_gatt_char = timeout
        with self.assertRaises(TimeoutError) as err:
            await m.read(c, KEY, lambda: NOW)
        self.assertEqual(err.exception.stage, 'clock')
        self.assertIs(err.exception.released, True)
        self.assertFalse(c.is_connected)
        c.disconnect = timeout
        with self.assertRaisesRegex(ValueError,'disconnect') as err:
            await m.read(c, KEY, lambda: NOW)
        self.assertEqual(err.exception.stage,'disconnect')
        self.assertIsNone(getattr(err.exception,'released',None))

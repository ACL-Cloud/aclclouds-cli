import assert from 'node:assert/strict';
import { it } from 'node:test';
import { selectServices, snapshots } from '../src/commands/services.js';
import { ApiClient } from '../src/api/client.js';
import { json, mockFetch, service } from './helpers.js';

it('combines game, kind, name and UUID filters', () => {
    const items = [service(), service({ name: 'Radio', service_type: 'discord' })];
    assert.deepEqual(selectServices(items, { search: 'RAD', type: 'bot' }), [items[1]]);
    assert.deepEqual(selectServices(items, { search: '4000', type: 'minecraft' }), [items[0]]);
});
it('keeps order and distinguishes unavailable, suspended and zero CPU', async () => {
    const { fetch, calls } = mockFetch({
        'GET /api/client/servers/abcd1234/resources': () => json({attributes: {current_state:'running',resources:{cpu_absolute:0,uptime:5200}}}),
    });
    const client = new ApiClient({panelUrl:'https://example.test',token:'fake',fetch});
    const rows = await snapshots(client, [service(),service({is_suspended:true}),service({identifier:'missing'})]);
    assert.deepEqual(rows.map(r => r.state), ['running','suspended','unknown']);
    assert.equal(rows[0]?.cpu,0);
    assert.equal(rows[0]?.uptime,5);
    assert.equal(calls.length,2);
    assert.ok(calls.every(r => r.method === 'GET'));
});

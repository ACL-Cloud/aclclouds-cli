import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ApiClient } from '../src/api/client.js';
import type { Service } from '../src/api/types.js';
import { collectFiles } from '../src/archive.js';
import { backupUnavailableReason, createBackup, listBackups, restoreBackup } from '../src/backups.js';
import { deployToGameService } from '../src/deploy/game.js';
import { CliError, ExitCode } from '../src/errors.js';
import { hostingAppId } from '../src/hosting.js';
import { fetchLogs } from '../src/logs.js';
import { getState, sendPower } from '../src/power.js';
import { createFolder, deleteFiles, importGithub, listDirectory, moveFile, parseGithubRepository, readTextFile } from '../src/remote-files.js';
import { listServices, matchService } from '../src/services.js';
import { downloadFile, uploadFile } from '../src/transfer.js';
import { type Handler, json, mockFetch, service, serviceList } from './helpers.js';

const PANEL = 'https://panel.test';
const APP = '5dfab1ac-0000-4000-8000-000000000001';
const H = `/api/client/hosting/apps/${APP}`;

/** A bot migrated from a game server: listed with its server, managed through its app. */
const migrated = service({
    identifier: 'bot11111',
    uuid: 'bot11111-1111-4111-8111-111111111111',
    name: 'Kokoro',
    service_type: 'discord',
    hosting_app: { id: APP, name: 'Kokoro', status: 'running', access: 'owner' },
});

/** A bot created on the hosting platform, as listServices shapes it. */
const native: Service = {
    identifier: APP,
    uuid: APP,
    name: 'Native',
    service_type: 'discord',
    hosting_app: { id: APP, access: 'owner' },
    hosting_backed: true,
};

const ok: Handler = () => json({ ok: true });

function client(routes: Record<string, Handler | Handler[]>) {
    // Any call to the old game server of a migrated bot is a bug: it is stopped for good.
    const { fetch, calls } = mockFetch({
        ...routes,
        [`POST /api/client/servers/${migrated.identifier}/power`]: () => json({ errors: [{ code: 'Conflict', detail: 'game server called' }] }, 409),
    });
    return { client: new ApiClient({ panelUrl: PANEL, token: 'secret', fetch }), calls };
}

function bodyOf(calls: ReturnType<typeof client>['calls'], method: string, path: string): unknown {
    const call = calls.find((c) => c.method === method && c.url.pathname === path);
    assert.ok(call, `${method} ${path} was called`);
    return call.body === undefined ? undefined : JSON.parse(call.body);
}

describe('hostingAppId', () => {
    it('gives the app of a migrated or native bot, null for the other services', () => {
        assert.equal(hostingAppId(migrated), APP);
        assert.equal(hostingAppId(native), APP);
        assert.equal(hostingAppId(service()), null);
        assert.equal(hostingAppId(service({ hosting_app: null })), null);
    });

    it('refuses a bot the account cannot open on the platform instead of calling its old server', () => {
        for (const access of ['none', 'admin']) {
            assert.throws(
                () => hostingAppId(service({ name: 'Shared', hosting_app: { id: null, access } })),
                (error: unknown) => error instanceof CliError && error.exitCode === ExitCode.FORBIDDEN && error.message.includes('hosting platform'),
            );
        }
    });
});

describe('listServices with the hosting platform', () => {
    it('adds the bots created on the platform, once, and only bots', async () => {
        const { client: api } = client({
            'GET /api/client': () => json(serviceList([service(), migrated])),
            'GET /api/client/hosting': () =>
                json({
                    apps: [
                        { id: APP, name: 'Kokoro', type: 'worker' },
                        { id: 'native-0000-4000-8000-000000000002', name: 'Native', type: 'worker', shared: true },
                        { id: 'site-0000-4000-8000-000000000003', name: 'Site', type: 'static' },
                    ],
                }),
        });

        const services = await listServices(api);

        assert.deepEqual(
            services.map((s) => s.name),
            ['Survival', 'Kokoro', 'Native'],
        );
        const bot = matchService(services, 'native');
        assert.equal(bot.identifier, 'native-0000-4000-8000-000000000002');
        assert.equal(bot.service_type, 'discord');
        assert.equal(bot.hosting_app?.access, 'shared');
        assert.equal(hostingAppId(bot), 'native-0000-4000-8000-000000000002');
    });

    it('ignores a token that cannot list the platform (limited to some services)', async () => {
        const { client: api } = client({
            'GET /api/client': () => json(serviceList([migrated])),
            'GET /api/client/hosting': () => json({ errors: [{ code: 'service_not_allowed', detail: 'no' }] }, 404),
        });

        assert.deepEqual(
            (await listServices(api)).map((s) => s.name),
            ['Kokoro'],
        );
    });
});

describe('power, state and logs of a bot on the platform', () => {
    it('sends the power action to the app', async () => {
        for (const bot of [migrated, native]) {
            const { client: api, calls } = client({ [`POST ${H}/power`]: () => json({ state: 'running' }) });
            await sendPower(api, bot, 'restart');
            assert.deepEqual(bodyOf(calls, 'POST', `${H}/power`), { action: 'restart' });
            assert.ok(calls.every((c) => !c.url.pathname.startsWith('/api/client/servers/')));
        }
    });

    it('reads the state from the worker', async () => {
        const states = ['running', 'restarting', 'stopped', 'crashed'];
        const { client: api } = client({ [`GET ${H}/worker`]: states.map((state) => () => json({ state })) });
        const seen: string[] = [];
        for (const _ of states) {
            seen.push(await getState(api, migrated));
        }
        assert.deepEqual(seen, ['running', 'starting', 'offline', 'offline']);
    });

    it('reads the output of the bot process', async () => {
        const { client: api } = client({ [`GET ${H}/logs`]: () => json({ runtime: 'one\ntwo\r\nthree\n', build: '' }) });
        assert.deepEqual(await fetchLogs(api, migrated, 2), ['two', 'three']);
        assert.deepEqual(await fetchLogs(api, migrated), ['one', 'two', 'three']);
    });

    it('returns no line for an empty console', async () => {
        const { client: api } = client({ [`GET ${H}/logs`]: () => json({ runtime: '' }) });
        assert.deepEqual(await fetchLogs(api, migrated), []);
    });

    it('keeps the game server routes for a game server', async () => {
        const { client: api, calls } = client({ 'POST /api/client/servers/abcd1234/power': () => new Response(null, { status: 204 }) });
        await sendPower(api, service(), 'start');
        assert.deepEqual(bodyOf(calls, 'POST', '/api/client/servers/abcd1234/power'), { signal: 'start' });
    });
});

describe('files of a bot on the platform', () => {
    it('lists a directory', async () => {
        const { client: api, calls } = client({
            [`GET ${H}/files`]: () =>
                json({
                    path: '/src',
                    entries: [
                        { name: 'index.js', type: 'file', size: 12, modified: '2026-11-05T10:00:00Z', editable: true },
                        { name: 'lib', type: 'dir', size: 0, modified: null, editable: false },
                    ],
                }),
        });

        const files = await listDirectory(api, migrated, 'src/');

        assert.equal(calls[0]?.url.searchParams.get('path'), '/src');
        assert.deepEqual(
            files.map((f) => [f.name, f.is_file, f.size]),
            [
                ['index.js', true, 12],
                ['lib', false, 0],
            ],
        );
    });

    it('reads, deletes, creates and moves with absolute paths', async () => {
        const { client: api, calls } = client({
            [`GET ${H}/files/content`]: () => json({ path: '/config.json', content: '{"a":1}', size: 7 }),
            [`POST ${H}/files/delete`]: ok,
            [`POST ${H}/files/mkdir`]: ok,
            [`POST ${H}/files/rename`]: ok,
        });

        assert.equal(await readTextFile(api, migrated, 'config.json'), '{"a":1}');
        assert.equal(calls[0]?.url.searchParams.get('path'), '/config.json');

        await deleteFiles(api, migrated, '/src', ['old.js', 'old']);
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/files/delete`), { paths: ['/src/old.js', '/src/old'] });

        await createFolder(api, migrated, '/data/cache');
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/files/mkdir`), { path: '/data/cache' });

        await moveFile(api, migrated, '/a.js', '/lib/a.js');
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/files/rename`), { from: '/a.js', to: '/lib/a.js' });
    });

    it('imports a GitHub repository through the app', async () => {
        const { client: api, calls } = client({ [`POST ${H}/files/github-import`]: ok });
        const target = await importGithub(api, native, parseGithubRepository('https://github.com/acme/bot.git'), { directory: '/', branch: 'main' });
        assert.equal(target, '/bot');
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/files/github-import`), {
            owner: 'acme',
            repo: 'bot',
            branch: 'main',
            directory: '/',
            destination: 'bot',
        });
    });

    it('rejects what is not a GitHub repository', () => {
        assert.throws(() => parseGithubRepository('not a repo'), CliError);
        assert.deepEqual(parseGithubRepository('acme/my.bot'), { owner: 'acme', repo: 'my.bot' });
    });
});

describe('transfers, deploy and backups of a bot on the platform', () => {
    let scratch: string;

    before(async () => {
        scratch = await mkdtemp(join(tmpdir(), 'aclclouds-hosting-'));
        await mkdir(join(scratch, 'bot'));
        await writeFile(join(scratch, 'bot', 'index.js'), 'console.log("hi")\n');
        await writeFile(join(scratch, 'local.txt'), 'hello');
    });

    after(async () => {
        await rm(scratch, { recursive: true, force: true });
    });

    it('uploads with the token (multipart field "file", target in path)', async () => {
        const { client: api, calls } = client({ [`POST ${H}/files/upload`]: ok });

        await uploadFile(api, migrated, join(scratch, 'local.txt'), '/data', 'renamed.txt');

        const call = calls.find((c) => c.url.pathname === `${H}/files/upload`);
        assert.equal(call?.headers.get('authorization'), 'Bearer secret');
        assert.equal(call?.url.searchParams.get('path'), '/data');
        const file = call?.form?.get('file');
        assert.ok(file instanceof Blob);
        assert.equal((file as File).name, 'renamed.txt');
        assert.equal(await (file as Blob).text(), 'hello');
    });

    it('downloads through the panel with the token', async () => {
        const { client: api, calls } = client({ [`GET ${H}/files/download`]: () => new Response('file body', { status: 200 }) });

        const result = await downloadFile(api, migrated, '/logs/app.log', scratch);

        assert.equal(result.path, join(scratch, 'app.log'));
        assert.equal(await readFile(result.path, 'utf8'), 'file body');
        const call = calls.find((c) => c.url.pathname === `${H}/files/download`);
        assert.equal(call?.headers.get('authorization'), 'Bearer secret');
        assert.equal(call?.url.searchParams.get('path'), '/logs/app.log');
    });

    it('deploys: clean removes the old entries (except keep and .trash), then uploads and extracts in place', async () => {
        const { client: api, calls } = client({
            [`GET ${H}/files`]: () =>
                json({
                    entries: [
                        { name: 'old.js', type: 'file', size: 1 },
                        { name: '.env', type: 'file', size: 1 },
                        { name: '.trash', type: 'dir', size: 0 },
                        { name: 'node_modules', type: 'dir', size: 0 },
                    ],
                }),
            [`POST ${H}/files/delete`]: ok,
            [`POST ${H}/files/upload`]: ok,
            [`POST ${H}/files/decompress`]: ok,
        });

        const root = join(scratch, 'bot');
        const result = await deployToGameService(api, native, root, await collectFiles(root), { directory: '/', clean: true, keep: ['.env'] });

        assert.deepEqual(bodyOf(calls, 'POST', `${H}/files/delete`), { paths: ['/old.js', '/node_modules'] });
        assert.deepEqual(result.removed, ['old.js', 'node_modules']);
        const archive = calls.find((c) => c.url.pathname === `${H}/files/upload`)?.form?.get('file') as File;
        assert.match(archive.name, /^\.aclclouds-deploy-[0-9a-f]{16}\.tar\.gz$/);
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/files/decompress`), { path: `/${archive.name}` });
        assert.equal(result.archiveKept, `/${archive.name}`);
        assert.deepEqual(
            calls.map((c) => `${c.method} ${c.url.pathname.replace(H, 'H')}`),
            ['GET H/files', 'POST H/files/delete', 'POST H/files/upload', 'POST H/files/decompress'],
        );
    });

    it('deploys without clean: nothing is deleted', async () => {
        const { client: api, calls } = client({ [`POST ${H}/files/upload`]: ok, [`POST ${H}/files/decompress`]: ok });
        const root = join(scratch, 'bot');
        await deployToGameService(api, migrated, root, await collectFiles(root), { directory: '/app', clean: false, keep: [] });
        assert.ok(calls.every((c) => !c.url.pathname.endsWith('/files/delete') && !c.url.pathname.endsWith('/files')));
        assert.equal(calls[0]?.url.searchParams.get('path'), '/app');
    });

    it('lists, creates and restores backups of the platform', async () => {
        const { client: api, calls } = client({
            [`GET ${H}/data-backups`]: () =>
                json({ enabled: true, backups: [{ name: 'b-20261105.tar.gz.enc', size_bytes: 2048, created_at: '2026-11-05T10:00:00Z', locked: false }] }),
            [`POST ${H}/data-backups`]: () => json({ backup: { name: 'b-new.tar.gz.enc', size_bytes: 10, created_at: '2026-11-05T11:00:00Z' } }, 201),
            [`POST ${H}/data-backups/b-20261105.tar.gz.enc/restore`]: () => json({ ok: true, restarted: true }),
        });

        const { backups, count } = await listBackups(api, migrated);
        assert.equal(count, 1);
        assert.equal(backups[0]?.uuid, 'b-20261105.tar.gz.enc');
        assert.equal(backups[0]?.bytes, 2048);
        assert.ok(backups[0]?.completed_at);

        const created = await createBackup(api, migrated, 'ignored');
        assert.equal(created.uuid, 'b-new.tar.gz.enc');
        assert.ok(created.completed_at, 'completed: the platform answers once the backup is made');
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/data-backups`), {});

        await restoreBackup(api, migrated, backups[0] as never, true);
        assert.deepEqual(bodyOf(calls, 'POST', `${H}/data-backups/b-20261105.tar.gz.enc/restore`), { code: false });
    });

    it('explains a bot without backup storage instead of failing the deploy', async () => {
        const { client: api } = client({
            [`POST ${H}/data-backups`]: () => json({ errors: [{ code: 'offnode_disabled', detail: 'Sauvegardes indisponibles pour ce bot.' }] }, 409),
        });
        const error = await createBackup(api, migrated).catch((e: unknown) => e);
        assert.equal(backupUnavailableReason(error), 'Sauvegardes indisponibles pour ce bot.');
    });
});

import type { ApiClient } from '../api/client.js';
import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';
import { unwrapItem } from '../api/fractal.js';
import type { Resources, Service, VpsStatus } from '../api/types.js';
import { requireClient } from '../context.js';
import { colorState, formatBytes, formatDuration, out, print, printJson, table } from '../output.js';
import { hostingAppId, hostingPowerState, hostingWorker } from '../hosting.js';
import { normalizeVpsState } from '../power.js';
import { listServices, resolveService, serviceKind, servicePath, serviceTypeLabel } from '../services.js';

function serviceStatus(service: Service): string {
    if (service.is_suspended) {
        return 'suspended';
    }
    if (service.is_installing) {
        return 'installing';
    }
    return service.status || 'active';
}

interface Filters { json?: boolean; type?: string; search?: string }

export function selectServices(list: Service[], options: Filters) {
    const type = options.type?.toLowerCase();
    const term = options.search?.trim().toLowerCase();
    return list.filter(s => (!type || serviceKind(s) === type || serviceTypeLabel(s) === type)
        && (!term || [s.identifier, s.uuid, s.name].some(v => v.toLowerCase().includes(term))));
}

function label(value: string) {
    return value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

async function services(options: Filters): Promise<void> {
    const client = await requireClient();
    const list = selectServices(await listServices(client), options);

    if (options.json) {
        printJson(
            list.map((s) => ({
                identifier: s.identifier,
                uuid: s.uuid,
                name: s.name,
                type: serviceTypeLabel(s),
                kind: serviceKind(s),
                status: serviceStatus(s),
                address: s.connection_addresses?.subdomain || s.connection_addresses?.primary || null,
            })),
        );
        return;
    }

    if (list.length === 0) {
        print('No services.');
        return;
    }
    print(
        table(
            ['ID', 'NAME', 'TYPE', 'STATUS', 'ADDRESS'],
            list.map((s) => [
                s.identifier,
                s.name,
                serviceTypeLabel(s),
                serviceStatus(s) === 'active' ? 'active' : out.yellow(serviceStatus(s)),
                s.connection_addresses?.subdomain || s.connection_addresses?.primary || '-',
            ]),
        ),
    );
}

async function readLive(client: ApiClient, service: Service) {
    const kind = serviceKind(service);
    const app = hostingAppId(service);

    let live: { state: string; cpu?: number; memory?: number; memoryLimit?: number; disk?: number; uptime?: number; error?: string };
    try {
        if (kind === 'vps') {
            const vps = await client.get<VpsStatus>(servicePath(service, '/vps/status'));
            live = {
                state: normalizeVpsState(vps.status),
                cpu: vps.cpu,
                memory: vps.memory?.used,
                memoryLimit: vps.memory?.total,
                uptime: vps.uptime,
            };
        } else if (app !== null) {
            const worker = await hostingWorker(client, app);
            live = {
                state: !worker.state ? 'unknown' : worker.state === 'crashed' ? 'crashed' : hostingPowerState(worker.state),
                cpu: worker.cpu_percent,
                memory: worker.mem_bytes,
                memoryLimit: worker.mem_limit_bytes || undefined,
                disk: worker.disk_bytes,
                uptime: worker.uptime_s,
            };
        } else {
            const resources = unwrapItem<Resources>(await client.get(servicePath(service, '/resources')));
            live = {
                state: resources.current_state,
                cpu: resources.resources?.cpu_absolute,
                memory: resources.resources?.memory_bytes,
                memoryLimit: service.limits?.memory ? service.limits.memory * 1024 * 1024 : undefined,
                disk: resources.resources?.disk_bytes,
                uptime: resources.resources?.uptime ? Math.floor(resources.resources.uptime / 1000) : undefined,
            };
        }
    } catch (error) {
        live = { state: 'unknown', error: error instanceof Error ? error.message : String(error) };
    }

    return live;
}

export async function snapshots(client: ApiClient, list: Service[]) {
    const inspect = async (s: Service) => {
        const base = { id: s.identifier, name: s.name, type: serviceTypeLabel(s) };
        if (s.is_suspended || s.is_installing) return { ...base, state: serviceStatus(s), cpu: null, memory: null, uptime: null };
        try {
            const l = await readLive(client, s);
            return { ...base, state: l.state || 'unknown', cpu: l.cpu ?? null, memory: l.memory ?? null, uptime: l.uptime ?? null };
        } catch {
            return { ...base, state: 'unknown', cpu: null, memory: null, uptime: null };
        }
    };
    const rows = [];
    for (let i = 0; i < list.length; i += 3) {
        rows.push(...await Promise.all(list.slice(i, i + 3).map(inspect)));
    }
    return rows;
}

async function overview(options: Filters & { limit: number }) {
    const client = await requireClient({ interactiveApprovals: false });
    const list = selectServices(await listServices(client), options);
    const rows = await snapshots(client, list.slice(0, options.limit));
    if (options.json) return printJson({ total: list.length, items: rows });
    print(out.bold('ACLClouds') + '  ' + rows.length + ' / ' + list.length + ' services');
    if (!rows.length) return print('No matches. Try aclclouds services.');
    print(table(['ID', 'NAME', 'TYPE', 'LIVE', 'CPU', 'RAM', 'UPTIME'], rows.map(r => [
        label(r.id), label(r.name), label(r.type), colorState(label(r.state)),
        r.cpu == null ? '-' : r.cpu.toFixed(1) + '%', formatBytes(r.memory), formatDuration(r.uptime),
    ])));
    if (rows.length < list.length) print('Showing a subset. Narrow with --search or --type.');
    if (rows.some(r => r.state === 'unknown')) print('Live data unavailable for some services. Run aclclouds status <id> for details.');
}

async function status(query: string, options: { json?: boolean }): Promise<void> {
    const client = await requireClient();
    const service = await resolveService(client, query);
    const kind = serviceKind(service);
    const app = hostingAppId(service);
    const live = await readLive(client, service);
    if (options.json) {
        printJson({ service, live });
        return;
    }

    const rows: [string, string][] = [
        ['Name', `${service.name} (${service.identifier})`],
        ['Type', serviceTypeLabel(service)],
        ['State', colorState(live.state) + (live.error ? out.dim(` (${live.error})`) : '')],
        ['Status', serviceStatus(service)],
        ['Address', service.connection_addresses?.subdomain || service.connection_addresses?.primary || '-'],
    ];
    if (app !== null) {
        rows.push(['Runs on', 'ACLClouds hosting platform']);
    }
    if (kind === 'vps') {
        rows.push(['SSH', service.vps?.ipv4 ? `${service.vps.username || 'root'}@${service.vps.ipv4}` : '-']);
        rows.push(['OS', service.vps?.os_template || '-']);
    }
    if (live.cpu !== undefined) {
        rows.push(['CPU', `${Number(live.cpu).toFixed(1)} %`]);
    }
    if (live.memory !== undefined) {
        rows.push(['Memory', `${formatBytes(live.memory)}${live.memoryLimit ? ` / ${formatBytes(live.memoryLimit)}` : ''}`]);
    }
    if (live.disk !== undefined) {
        rows.push(['Disk', formatBytes(live.disk)]);
    }
    if (live.uptime) {
        rows.push(['Uptime', formatDuration(live.uptime)]);
    }
    if (service.plan?.name) {
        rows.push(['Plan', service.plan.name]);
    }
    if (service.expires_at) {
        rows.push(['Renewal', new Date(service.expires_at).toLocaleString()]);
    }

    for (const [label, value] of rows) {
        print(`${out.dim(label.padEnd(8))} ${value}`);
    }
}

export function registerServiceCommands(program: Command): void {
    program
        .command('overview')
        .alias('top')
        .description('Live snapshot of your services, including CPU, RAM and uptime')
        .option('--type <type>', 'filter by kind or game')
        .option('--search <text>', 'match name or ID')
        .option('--limit <n>', 'maximum live checks (1-50)', (value: string) => {
            if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(value)) throw new InvalidArgumentError('Choose 1 to 50 services.');
            return Number(value);
        }, 10)
        .option('--json', 'JSON output')
        .action(overview);

    program
        .command('services')
        .option('--search <text>', 'match name or ID')
        .alias('ls')
        .description('List your services (game servers, bots, VPS)')
        .option('--type <type>', 'only one kind: game, bot, vps, or a game (minecraft...)')
        .option('--json', 'JSON output')
        .action((options: { json?: boolean; type?: string }) => services(options));

    program
        .command('status')
        .argument('<service>', 'identifier, uuid or name')
        .description('Show a service with its live state and resources')
        .option('--json', 'JSON output')
        .action((query: string, options: { json?: boolean }) => status(query, options));
}

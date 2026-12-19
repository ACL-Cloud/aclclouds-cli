import type { ApiClient } from './api/client.js';
import { unwrapItem, unwrapList } from './api/fractal.js';
import type { Backup, Service } from './api/types.js';
import { type Sleep, sleep as defaultSleep } from './approvals.js';
import { ApiError, CliError, ExitCode } from './errors.js';
import { hostingAppId, hostingPath } from './hosting.js';
import { serviceKind, servicePath } from './services.js';

export function requireWingsService(service: Service, what: string): void {
    if (serviceKind(service) === 'vps') {
        throw new CliError(
            `${what} is available for game servers and bots, not for a VPS.`,
            ExitCode.USAGE,
            'On a VPS, use `aclclouds exec` or SSH, and the snapshots of the panel.',
        );
    }
}

interface HostingBackup {
    name?: string;
    size_bytes?: number;
    created_at?: string | null;
    locked?: boolean;
}

/** A backup of the hosting platform: its name is its identifier, and it is complete once listed. */
function fromHosting(backup: HostingBackup): Backup {
    const name = String(backup.name ?? '');
    const created = backup.created_at ?? new Date(0).toISOString();
    return {
        uuid: name,
        name,
        is_successful: true,
        is_locked: Boolean(backup.locked),
        bytes: Number(backup.size_bytes ?? 0),
        created_at: created,
        completed_at: created,
    };
}

export async function listBackups(client: ApiClient, service: Service): Promise<{ backups: Backup[]; count: number }> {
    const app = hostingAppId(service);
    if (app !== null) {
        const response = await client.get<{ backups?: unknown }>(hostingPath(app, '/data-backups'));
        const backups = (Array.isArray(response?.backups) ? (response.backups as HostingBackup[]) : []).map(fromHosting);
        return { backups, count: backups.length };
    }
    const page = unwrapList<Backup>(await client.get(servicePath(service, '/backups'), { per_page: 50 }));
    const count = typeof page.meta?.backup_count === 'number' ? page.meta.backup_count : page.items.length;
    return { backups: page.items, count };
}

/**
 * Starts a backup. On the hosting platform the backup is made before the answer (and named by the
 * platform): the result is already completed.
 */
export async function createBackup(client: ApiClient, service: Service, name?: string): Promise<Backup> {
    const app = hostingAppId(service);
    if (app !== null) {
        const response = await client.request<{ backup?: HostingBackup }>({
            method: 'POST',
            path: hostingPath(app, '/data-backups'),
            json: {},
            timeoutMs: 15 * 60_000,
        });
        return fromHosting(response?.backup ?? {});
    }
    return unwrapItem<Backup>(await client.post(servicePath(service, '/backups'), name ? { name } : {}));
}

/** Restores a backup. Hosting platform: the data only (as in the panel), `truncate` does not apply. */
export async function restoreBackup(client: ApiClient, service: Service, backup: Backup, truncate: boolean): Promise<void> {
    const app = hostingAppId(service);
    if (app !== null) {
        await client.request({
            method: 'POST',
            path: hostingPath(app, `/data-backups/${encodeURIComponent(backup.uuid)}/restore`),
            json: { code: false },
            timeoutMs: 15 * 60_000,
        });
        return;
    }
    await client.post(servicePath(service, `/backups/${backup.uuid}/restore`), { truncate });
}

/** Waits until the backup is completed (successful or failed). */
export async function waitForBackup(
    client: ApiClient,
    service: Service,
    uuid: string,
    options: { timeoutMs?: number; sleep?: Sleep; now?: () => number } = {},
): Promise<Backup> {
    if (hostingAppId(service) !== null) {
        // Created synchronously by the platform.
        const found = (await listBackups(client, service)).backups.find((backup) => backup.uuid === uuid);
        if (!found) {
            throw new CliError(`Backup ${uuid} not found.`, ExitCode.NOT_FOUND);
        }
        return found;
    }
    const wait = options.sleep ?? defaultSleep;
    const now = options.now ?? Date.now;
    const deadline = now() + (options.timeoutMs ?? 15 * 60_000);
    while (now() < deadline) {
        await wait(3000);
        const backup = unwrapItem<Backup>(await client.get(servicePath(service, `/backups/${uuid}`)));
        if (backup.completed_at) {
            return backup;
        }
    }
    throw new CliError('Timed out waiting for the backup to finish.', ExitCode.TIMEOUT);
}

/**
 * Why a backup cannot be created, when it is a limit of the offer rather
 * than an error: limit reached, or no backups on free offers.
 */
export function backupUnavailableReason(error: unknown): string | null {
    if (!(error instanceof ApiError)) {
        return null;
    }
    if (error.code === 'TooManyBackupsException') {
        return `${error.message} Delete an old backup (panel or \`aclclouds backups ls\`) to make room.`;
    }
    if (error.status === 403 && /sauvegarde|backup/i.test(error.message) && error.code !== 'insufficient_scope') {
        return error.message;
    }
    // Hosting platform: no backup storage for this bot (409 of the platform).
    if (error.status === 409 && error.endpoint.includes('/data-backups')) {
        return error.message;
    }
    return null;
}

export function matchBackup(backups: Backup[], query: string): Backup {
    const lower = query.toLowerCase();
    const exact = backups.find((backup) => backup.uuid.toLowerCase() === lower);
    if (exact) {
        return exact;
    }
    const candidates = backups.filter(
        (backup) => backup.uuid.toLowerCase().startsWith(lower) || backup.name.toLowerCase() === lower,
    );
    if (candidates.length === 1) {
        return candidates[0] as Backup;
    }
    throw new CliError(
        candidates.length === 0 ? `No backup matches "${query}".` : `"${query}" matches ${candidates.length} backups.`,
        ExitCode.NOT_FOUND,
        'Run `aclclouds backups ls <service>` and use the full id.',
    );
}

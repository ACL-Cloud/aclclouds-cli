import { posix } from 'node:path';
import type { ApiClient } from './api/client.js';
import { unwrapList } from './api/fractal.js';
import type { FileObject, Service } from './api/types.js';
import { CliError, ExitCode } from './errors.js';
import { absolutePath, hostingAppId, hostingPath } from './hosting.js';
import { servicePath } from './services.js';
import { remotePath } from './transfer.js';

/**
 * File manager of a game server or bot. Bots on the hosting platform use its routes (absolute paths,
 * `{entries}` listing, JSON file content); the others use the game server routes.
 */

interface HostingEntry {
    name?: string;
    type?: string;
    size?: number;
    modified?: string | number | null;
}

function modifiedAt(value: HostingEntry['modified']): string | undefined {
    if (typeof value === 'number') {
        // Seconds since the epoch.
        return new Date(value * 1000).toISOString();
    }
    return typeof value === 'string' && value !== '' ? value : undefined;
}

export async function listDirectory(client: ApiClient, service: Service, directory: string): Promise<FileObject[]> {
    const path = remotePath(directory);
    const app = hostingAppId(service);
    if (app !== null) {
        const response = await client.get<{ entries?: unknown }>(hostingPath(app, '/files'), { path });
        const entries = Array.isArray(response?.entries) ? (response.entries as HostingEntry[]) : [];
        return entries.map((entry) => ({
            name: String(entry.name ?? ''),
            size: Number(entry.size ?? 0),
            is_file: entry.type !== 'dir',
            is_symlink: entry.type === 'link',
            modified_at: modifiedAt(entry.modified),
        }));
    }
    return unwrapList<FileObject>(await client.get(servicePath(service, '/files/list'), { directory: path })).items;
}

export async function readTextFile(client: ApiClient, service: Service, file: string): Promise<string> {
    const path = remotePath(file);
    const app = hostingAppId(service);
    if (app !== null) {
        const response = await client.get<{ content?: unknown }>(hostingPath(app, '/files/content'), { path });
        return typeof response?.content === 'string' ? response.content : '';
    }
    const content = await client.request<string>({
        method: 'GET',
        path: servicePath(service, '/files/contents'),
        query: { file: path },
        raw: true,
    });
    return content ?? '';
}

/** Deletes `names` inside `root` (one request: one approval when the account holder must approve it). */
export async function deleteFiles(client: ApiClient, service: Service, root: string, names: string[]): Promise<void> {
    const directory = remotePath(root);
    const app = hostingAppId(service);
    if (app !== null) {
        // Moved to the trash of the bot (restorable for 7 days in the panel).
        await client.post(hostingPath(app, '/files/delete'), { paths: names.map((name) => absolutePath(directory, name)) });
        return;
    }
    await client.post(servicePath(service, '/files/delete'), { root: directory, files: names });
}

export async function createFolder(client: ApiClient, service: Service, path: string): Promise<void> {
    const target = remotePath(path);
    const app = hostingAppId(service);
    if (app !== null) {
        await client.post(hostingPath(app, '/files/mkdir'), { path: target });
        return;
    }
    await client.post(servicePath(service, '/files/create-folder'), { root: posix.dirname(target), name: posix.basename(target) });
}

export async function moveFile(client: ApiClient, service: Service, from: string, to: string): Promise<void> {
    const source = remotePath(from);
    const destination = remotePath(to);
    const app = hostingAppId(service);
    if (app !== null) {
        await client.post(hostingPath(app, '/files/rename'), { from: source, to: destination });
        return;
    }
    await client.request({
        method: 'PUT',
        path: servicePath(service, '/files/rename'),
        json: { root: '/', files: [{ from: source.slice(1), to: destination.slice(1) }] },
    });
}

/** Extracts an archive (.tar.gz, .zip) of a bot on the hosting platform in its own directory. */
export async function decompressOnHosting(client: ApiClient, appId: string, archive: string): Promise<void> {
    await client.request({
        method: 'POST',
        path: hostingPath(appId, '/files/decompress'),
        json: { path: remotePath(archive) },
        timeoutMs: 15 * 60_000,
    });
}

export interface GithubRepository {
    owner: string;
    repo: string;
}

/** `owner/repo`, `https://github.com/owner/repo(.git)`. */
export function parseGithubRepository(value: string): GithubRepository {
    const cleaned = value
        .trim()
        .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
        .replace(/(\.git)?\/?$/, '');
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/.exec(cleaned);
    if (!match || match[2] === '.' || match[2] === '..') {
        throw new CliError(`Not a GitHub repository: ${value}`, ExitCode.USAGE, 'Use owner/repo or https://github.com/owner/repo.');
    }
    return { owner: match[1] as string, repo: match[2] as string };
}

/** Copies a public GitHub repository (or one branch) into `directory/destination` of the service. */
export async function importGithub(
    client: ApiClient,
    service: Service,
    repository: GithubRepository,
    options: { directory?: string; destination?: string; branch?: string },
): Promise<string> {
    const directory = remotePath(options.directory ?? '/');
    const destination = options.destination || repository.repo;
    const body = {
        owner: repository.owner,
        repo: repository.repo,
        ...(options.branch ? { branch: options.branch } : {}),
        directory,
        destination,
    };
    const app = hostingAppId(service);
    await client.request({
        method: 'POST',
        path: app !== null ? hostingPath(app, '/files/github-import') : servicePath(service, '/files/github-import'),
        json: body,
        timeoutMs: 15 * 60_000,
    });
    return absolutePath(directory, destination);
}

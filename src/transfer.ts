import * as fs from 'node:fs';
import { readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { type ApiClient, readBody, toApiError } from './api/client.js';
import { unwrapItem } from './api/fractal.js';
import type { Service } from './api/types.js';
import { ApiError, CliError, ExitCode } from './errors.js';
import { hostingAppId, hostingPath } from './hosting.js';
import { servicePath } from './services.js';

const TRANSFER_TIMEOUT_MS = 30 * 60_000;

/** `/a/b` form of a path on the service (no trailing slash, `..` refused). */
export function remotePath(path: string | undefined): string {
    const value = `/${(path ?? '').replace(/\\/g, '/')}`;
    const normalized = posix.normalize(value).replace(/\/+$/, '');
    if (value.split('/').includes('..')) {
        throw new CliError(`Invalid path on the service: ${path}`, ExitCode.USAGE);
    }
    return normalized === '' ? '/' : normalized;
}

// Bun can keep the source path on file-backed blobs despite FormData's filename argument.
async function namedUpload(path: string, name: string): Promise<Blob> {
    const blob = await fileBlob(path);
    return typeof File === 'function' ? new File([blob], name, { type: blob.type }) : blob;
}

async function fileBlob(path: string): Promise<Blob> {
    const openAsBlob = (fs as unknown as { openAsBlob?: (path: string) => Promise<Blob> }).openAsBlob;
    if (typeof openAsBlob === 'function') {
        return openAsBlob(path);
    }
    return new Blob([await readFile(path)]);
}

async function signedUrl(client: ApiClient, path: string, query?: Record<string, string>): Promise<string> {
    const { url } = unwrapItem<{ url?: string }>(await client.get(path, query));
    if (!url) {
        throw new CliError('The panel did not return a transfer URL.', ExitCode.ERROR);
    }
    return url;
}

function tooLarge(): CliError {
    return new CliError(
        'The file is larger than the upload limit of this service.',
        ExitCode.ERROR,
        'Exclude large files with .aclignore, or deploy smaller parts.',
    );
}

/**
 * Uploads a local file into `directory` on a game server or bot: through the
 * signed Wings URL (multipart field `files`, query `directory`), or for a bot
 * on the hosting platform through its upload route with the token (field `file`,
 * query `path`).
 */
export async function uploadFile(
    client: ApiClient,
    service: Service,
    localPath: string,
    directory: string,
    name: string = basename(localPath),
): Promise<void> {
    const info = await stat(localPath).catch(() => null);
    if (!info?.isFile()) {
        throw new CliError(`${localPath} is not a file.`, ExitCode.USAGE);
    }

    const app = hostingAppId(service);
    if (app !== null) {
        const form = new FormData();
        form.append('file', await namedUpload(localPath, name), name);
        try {
            await client.request({
                method: 'POST',
                path: hostingPath(app, '/files/upload'),
                query: { path: remotePath(directory) },
                form,
                timeoutMs: TRANSFER_TIMEOUT_MS,
            });
        } catch (error) {
            // Over the limit of the web server (the limit of the offer comes back as a 422 that explains it).
            if (error instanceof ApiError && error.status === 413) {
                throw tooLarge();
            }
            throw error;
        }
        return;
    }

    const url = new URL(await signedUrl(client, servicePath(service, '/files/upload')));
    url.searchParams.set('directory', remotePath(directory));

    const form = new FormData();
    form.append('files', await namedUpload(localPath, name), name);

    let response: Response;
    try {
        response = await client.fetch(url.toString(), {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
        });
    } catch (error) {
        throw new CliError(`Upload failed: ${error instanceof Error ? error.message : String(error)}`, ExitCode.ERROR);
    }

    if (!response.ok) {
        if (response.status === 413) {
            throw tooLarge();
        }
        throw toApiError(response.status, 'POST upload', await readBody(response));
    }
}

/** Downloads a file of a game server or bot to `localPath` (a file, or an existing directory). */
export async function downloadFile(
    client: ApiClient,
    service: Service,
    path: string,
    localPath: string,
): Promise<{ path: string; bytes: number }> {
    const source = remotePath(path);
    const localInfo = await stat(localPath).catch(() => null);
    const target = localInfo?.isDirectory() ? join(localPath, posix.basename(source)) : localPath;

    let response: Response;
    const app = hostingAppId(service);
    if (app !== null) {
        // Hosting platform: streamed by the panel, with the token.
        response = await client.request<Response>({
            method: 'GET',
            path: hostingPath(app, '/files/download'),
            query: { path: source },
            stream: true,
            timeoutMs: TRANSFER_TIMEOUT_MS,
        });
    } else {
        const url = await signedUrl(client, servicePath(service, '/files/download'), { file: source });
        try {
            response = await client.fetch(url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
        } catch (error) {
            throw new CliError(`Download failed: ${error instanceof Error ? error.message : String(error)}`, ExitCode.ERROR);
        }
    }
    if (!response.ok || !response.body) {
        throw toApiError(response.status, 'GET download', await readBody(response));
    }

    const temporary = `${target}.aclclouds-part`;
    try {
        await pipeline(
            Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
            fs.createWriteStream(temporary),
        );
        await rename(temporary, target);
    } catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
    return { path: target, bytes: (await stat(target)).size };
}

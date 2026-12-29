/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2024-2025 Posit Software, PBC. All rights reserved.
 *  Licensed under the Elastic License 2.0. See LICENSE.txt for license information.
 *--------------------------------------------------------------------------------------------*/

import { getErrorMessage, formatErrorForLogging } from '../shared/errors';
import * as vscode from 'vscode';
import * as positron from './positron';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import type { ChildProcess } from 'child_process';
import { ClientHeartbeat, ServerStatus, Status } from './kcclient/api';
import {
    PositronSupervisorApi,
    JupyterKernelExtra,
    JupyterKernelSpec,
    JupyterLanguageRuntimeSession,
} from './positron-supervisor';
import { DisconnectedEvent, DisconnectReason, KallichoreSession } from './KallichoreSession';
import { Barrier, PromiseHandles, withTimeout } from './async';
import { LogStreamer } from './LogStreamer';
import { createUniqueId, summarizeError, summarizeAxiosError } from './util';
import { isAxiosError } from './httpClient';
import { KallichoreServerState } from './ServerState';
import { KallichoreApiInstance, KallichoreTransport } from './KallichoreApiInstance';
import { McpFrontend } from './McpFrontend';
import { KallichoreInstances } from './KallichoreInstances';
import { DapComm } from './DapComm';
import { HandshakeSocket } from './HandshakeSocket';
import { formatRawSupervisorLine } from '../logging/logSinks';
import { redactLaunchText } from './launchDiagnostics';
import {
    SupervisorProcessLease,
    launchSupervisorProcess,
    configureSupervisorProcess,
    createSupervisorLogTerminal,
} from './SupervisorProcess';
import { createReloadPersistentState, type EphemeralMemento } from '../runtime/ephemeralState';

export const KALLICHORE_STATE_KEY = 'positron-supervisor';
const HANDSHAKE_SOCKET_ENV_VAR = 'POSITRON_SUPERVISOR_HANDSHAKE_SOCKET';

/**
 * Determines if a base path is using a domain socket transport
 * @param basePath The base path to check
 * @returns True if the base path uses a domain socket
 */
function isDomainSocketPath(basePath: string): boolean {
    return basePath.includes('unix:');
}

/**
 * Determines if a base path is using a named pipe transport
 * @param basePath The base path to check
 * @returns True if the base path uses a named pipe
 */
function isNamedPipePath(basePath: string): boolean {
    return basePath.includes('npipe:');
}

/**
 * Extracts the socket path from a domain socket base path
 * @param basePath The base path containing the socket reference
 * @returns The socket file path, or null if not a domain socket path
 */
function extractSocketPath(basePath: string): string | null {
    const match = basePath.match(/unix:([^:]+)/);
    return match ? match[1] : null;
}

/**
 * Extracts the pipe name from a named pipe base path
 * @param basePath The base path containing the pipe reference
 * @returns The pipe name, or null if not a named pipe path
 */
function extractPipeName(basePath: string): string | null {
    const match = basePath.match(/npipe:([^:]+)/);
    return match ? match[1] : null;
}

/** Returns true when an HTTP client error represents a stale-token response. */
export function isUnauthorizedError(err: unknown): boolean {
    return isAxiosError(err) && (err.response?.status === 401 || err.status === 401);
}

/** Returns true only when both server identities exist and differ. */
export function isServerIdentityStale(
    savedServerId: string | undefined,
    liveServerId: string | undefined,
): boolean {
    return !!savedServerId && !!liveServerId && savedServerId !== liveServerId;
}

/** Returns whether the supervisor process is owned by this application. */
export function sharesApplicationLifetime(uiKind: vscode.UIKind, shutdownTimeout: string): boolean {
    if (uiKind === vscode.UIKind.Web) {
        return false;
    }
    return shutdownTimeout === 'immediately';
}

/**
 * Returns whether reconnect state must survive a future application launch.
 * "when idle" is intentionally not a reconnect target: it only remains alive
 * long enough to finish in-flight work.
 */
export function isReconnectTarget(uiKind: vscode.UIKind, shutdownTimeout: string): boolean {
    if (uiKind === vscode.UIKind.Web) {
        return true;
    }
    return shutdownTimeout !== 'immediately' && shutdownTimeout !== 'when idle';
}

/** Writes reconnect state to exactly one lifetime-appropriate storage tier. */
export async function saveServerStateToTier(
    useEphemeral: boolean,
    ephemeralState: Pick<vscode.Memento, 'update'>,
    persistentState: Pick<vscode.Memento, 'update'>,
    state: KallichoreServerState | undefined,
): Promise<void> {
    if (useEphemeral) {
        await ephemeralState.update(KALLICHORE_STATE_KEY, state);
        await persistentState.update(KALLICHORE_STATE_KEY, undefined);
    } else {
        await persistentState.update(KALLICHORE_STATE_KEY, state);
        await ephemeralState.update(KALLICHORE_STATE_KEY, undefined);
    }
}

/** Selects the preferred tier, with fallback for configuration migration. */
export function selectServerState(
    useEphemeral: boolean,
    ephemeral: KallichoreServerState | undefined,
    persistent: KallichoreServerState | undefined,
): KallichoreServerState | undefined {
    return useEphemeral ? (ephemeral ?? persistent) : (persistent ?? ephemeral);
}

/**
 * Quotes one argument for a PowerShell Start-Process -ArgumentList array.
 * Start-Process joins array elements with spaces before invoking a batch file,
 * so arguments containing spaces need an additional pair of double quotes.
 */
export function quotePowerShellArgument(argument: string): string {
    const escapedArgument = argument.replace(/'/g, "''");
    return argument.includes(' ') ? `'"${escapedArgument}"'` : `'${escapedArgument}'`;
}

export class ServerStatusPollingTimeoutError extends Error {
    constructor(readonly elapsedMs: number) {
        super(`Kallichore server did not start after ${elapsedMs}ms`);
        this.name = 'ServerStatusPollingTimeoutError';
    }
}

interface ServerStatusPollingOptions {
    timeoutMs: number;
    startedAt?: number;
    isProcessExited?: () => boolean;
    now?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
    onRetry?: (error: unknown, attempt: number, elapsedMs: number) => void;
}

/** Polls server status until it succeeds or the configured startup time expires. */
export async function pollServerStatusUntilReady<T>(
    request: () => Promise<T>,
    options: ServerStatusPollingOptions,
): Promise<T> {
    const now = options.now ?? Date.now;
    const sleep =
        options.sleep ??
        ((milliseconds: number) =>
            new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
    const startedAt = options.startedAt ?? now();
    let attempt = 0;

    while (true) {
        attempt++;
        try {
            return await request();
        } catch (err) {
            const elapsed = Math.max(0, now() - startedAt);
            if (options.isProcessExited?.()) {
                throw new Error('The supervisor process exited before the server was ready.');
            }

            const code = (err as { code?: unknown })?.code;
            const retryable = code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ETIMEDOUT';
            if (!retryable) {
                throw err;
            }
            if (elapsed >= options.timeoutMs) {
                throw new ServerStatusPollingTimeoutError(elapsed);
            }

            options.onRetry?.(err, attempt, elapsed);
            await sleep(Math.min(100, options.timeoutMs - elapsed));
        }
    }
}

export class KCApi implements PositronSupervisorApi {
    /** The DAP comm class */
    readonly DapComm = DapComm;

    /** The instance of the API; the API is code-generated from the Kallichore
     * OpenAPI spec */
    private _api: KallichoreApiInstance;

    /** A barrier that opens when the Kallichore server has successfully started;
     * used to hold operations until we're online */
    private _started: Barrier = new Barrier();

    /**
     * If we're currently starting, this is the promise that resolves when the
     * server is online.
     */
    private _starting: PromiseHandles<void> | undefined;
    private _stopping: Promise<void> | undefined;

    /** The currently active sessions (only the ones used by this client; does
     * not track the full set of sessions on the Kallichore server) */
    private readonly _sessions: Array<KallichoreSession> = [];
    private readonly _mcp: McpFrontend;

    /**
     * The streamer for the Kallichore server logs
     */
    private _logStreamer: LogStreamer | undefined;

    /**
     * An array of disposables that need to be cleaned up when the API is disposed.
     */
    private _disposables: vscode.Disposable[] = [];

    /**
     * Optional log display. Closing it never controls the server process.
     */
    private _terminal: vscode.Terminal | undefined;
    private _processLease: SupervisorProcessLease | undefined;
    private _disposed = false;
    private _launcherProcess: ChildProcess | undefined;

    /**
     * Whether the server is a new server that was just started in this
     * Positron session.
     */
    private _newSupervisor = true;

    /**
     * Whether or not we are showing the disconnected warning dialog
     */
    private _showingDisconnectedWarning = false;

    private readonly _ephemeralState: EphemeralMemento;

    /**
     * Create a new Kallichore API object.
     *
     * @param _context The extension context
     * @param _log A log output channel for the extension
     * @param _transport The transport type to use
     * @param _reconnect Whether to attempt reconnect to an existing server
     */
    constructor(
        private readonly _context: vscode.ExtensionContext,
        private readonly _log: vscode.OutputChannel,
        private readonly _transport: KallichoreTransport,
        private readonly _reconnect: boolean,
        ephemeralState?: EphemeralMemento,
    ) {
        this._api = new KallichoreApiInstance(_transport);
        this._mcp = new McpFrontend(
            _context,
            () =>
                this._sessions
                    .filter((session) => session.runtimeState !== positron.RuntimeState.Exited)
                    .map((session) => session.metadata.sessionId),
            (message) => this.log(message, vscode.LogLevel.Info),
        );
        this._disposables.push(this._mcp);
        this._ephemeralState =
            ephemeralState ?? createReloadPersistentState(this._context.workspaceState);

        // Start Kallichore eagerly so it's warm when we start trying to create
        // or restore sessions.
        this.ensureStarted()
            .then(async () => {
                // Once the server is started, begin sending client heartbeats to
                // keep the server alive.
                this.startClientHeartbeat();
            })
            .catch((err) => {
                this.log(
                    `Failed to start Kallichore server: ${getErrorMessage(err)}`,
                    vscode.LogLevel.Error,
                );
            });
    }

    /**
     * Register commands for the supervisor.
     */
    public registerCommands(): void {
        this._context.subscriptions.push(
            vscode.commands.registerCommand('positron.supervisor.reconnectSession', () => {
                this.reconnectActiveSession();
            }),
        );

        this._context.subscriptions.push(
            vscode.commands.registerCommand('positron.supervisor.restartSupervisor', async () => {
                try {
                    await this.restartSupervisor();
                    void vscode.window.showInformationMessage(
                        vscode.l10n.t('Kernel supervisor successfully restarted'),
                    );
                } catch {
                    void vscode.window.showErrorMessage(
                        vscode.l10n.t(
                            'Failed to restart the supervisor. Refresh and check the Supervisor log.',
                        ),
                    );
                }
            }),
        );

        // Listen for changes to the idle shutdown hours config setting; if the
        // server is running, apply the change immediately
        if (vscode.env.uiKind === vscode.UIKind.Desktop) {
            const configListener = vscode.workspace.onDidChangeConfiguration(async (event) => {
                if (event.affectsConfiguration('kernelSupervisor.shutdownTimeout')) {
                    if (this._started.isOpen()) {
                        this.log(
                            'Updating server configuration with new shutdown timeout: ' +
                                this.getShutdownHours(),
                            vscode.LogLevel.Debug,
                        );
                        this.updateIdleTimeout();
                        this._processLease?.renew();
                        if (this._reconnect) {
                            await this.migrateServerState();
                        }
                    }
                }
            });
            this._context.subscriptions.push(configListener);
        }

        // Listen for changes to the resource monitor settings
        this._context.subscriptions.push(
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (
                    event.affectsConfiguration('kernelSupervisor.resourceUsagePollInterval') ||
                    event.affectsConfiguration('kernelSupervisor.resourceUsageIncludeChildren')
                ) {
                    if (this._started.isOpen()) {
                        this.updateResourceMonitorConfig();
                    }
                }
            }),
        );
    }

    private _describeTerminalExitReason(reason: vscode.TerminalExitReason | undefined): string {
        if (reason === undefined) {
            return 'unknown reason';
        }

        switch (reason) {
            case vscode.TerminalExitReason.Process:
                return 'the process exited';
            case vscode.TerminalExitReason.User:
                return 'the user closed the terminal';
            case vscode.TerminalExitReason.Unknown:
                return 'an unknown error occurred';
            case vscode.TerminalExitReason.Extension:
                return 'the extension closed the terminal';
            case vscode.TerminalExitReason.Shutdown:
                return 'the terminal was closed due to shutdown';
            default:
                return `reason code ${reason}`;
        }
    }

    private _shouldIgnoreTerminalCloseDuringStartup(
        shutdownTimeout: string,
        exitStatus: vscode.TerminalExitStatus | undefined,
    ): boolean {
        return (
            shutdownTimeout !== 'immediately' &&
            (exitStatus?.code === undefined || exitStatus.code === 0)
        );
    }

    private async _waitForTerminalProcessId(startupTimeout: number): Promise<number | undefined> {
        if (!this._terminal) {
            throw new Error('Terminal has not been created');
        }

        return withTimeout(
            Promise.resolve(this._terminal.processId),
            startupTimeout,
            `Timed out waiting for supervisor terminal PID after ${startupTimeout}ms`,
        );
    }

    private _logDetailedError(prefix: string, error: unknown): void {
        this.log(redactLaunchText(`${prefix}: ${summarizeError(error)}`), vscode.LogLevel.Error);

        if (!error || typeof error !== 'object') {
            return;
        }

        const candidate = error as { stack?: unknown; cause?: unknown };
        if (typeof candidate.stack === 'string' && candidate.stack.trim().length > 0) {
            this.log(redactLaunchText(`Stack trace: ${candidate.stack}`), vscode.LogLevel.Debug);
        }

        if (candidate.cause !== undefined) {
            this.log(
                redactLaunchText(`Caused by: ${summarizeError(candidate.cause)}`),
                vscode.LogLevel.Debug,
            );
            if (candidate.cause && typeof candidate.cause === 'object') {
                const cause = candidate.cause as { stack?: unknown };
                if (typeof cause.stack === 'string' && cause.stack.trim().length > 0) {
                    this.log(
                        redactLaunchText(`Cause stack trace: ${cause.stack}`),
                        vscode.LogLevel.Debug,
                    );
                }
            }
        }
    }

    /**
     * Ensures that the server has been started. If the server is already
     * started, this is a no-op. If the server is starting, this waits for the
     * server to start. If the server is not started, this starts the server.
     *
     * @returns A promise that resolves when the Kallichore server is online.
     */
    public async ensureStarted(): Promise<void> {
        if (this._stopping) {
            await this._stopping;
        }

        // If the server is already started, we're done
        if (this._started.isOpen()) {
            return;
        }

        // If we're currently starting, just wait for that to finish
        if (this._starting) {
            return this._starting.promise;
        }

        // Create a new starting promise and start the server
        this._starting = new PromiseHandles<void>();
        this.start()
            .then(() => {
                this._starting?.resolve();
                this._starting = undefined;
            })
            .catch((err) => {
                // Failed startup must not leave a continuously renewed orphan lease.
                this._processLease?.dispose();
                this._processLease = undefined;
                this.stopPendingLauncher();
                this._starting?.reject(err);
                this._starting = undefined;
            });
        return this._starting.promise;
    }

    /**
     * Starts a new Kallichore server. If a server is already running, it will
     * attempt to reconnect to it. Returns a promise that resolves when the
     * server is online.
     *
     * @throws An error if the server cannot be started or reconnected to.
     */
    async start() {
        // In remote/server mode a broker may already own the Kallichore process
        // and replay its connection details over a handshake socket.
        const brokerSocket = process.env[HANDSHAKE_SOCKET_ENV_VAR];
        if (brokerSocket) {
            try {
                const config = vscode.workspace.getConfiguration('kernelSupervisor');
                const startupTimeout = config.get<number>('startupTimeout', 10) * 1000;
                const connectionContents = await HandshakeSocket.connect(
                    brokerSocket,
                    startupTimeout,
                );
                if (await this.reconnect(connectionContents)) {
                    this.log(
                        `Connected to previously established supervisor over ${HANDSHAKE_SOCKET_ENV_VAR}.`,
                        vscode.LogLevel.Debug,
                    );
                    return;
                }
            } catch (err) {
                this.log(
                    `Error connecting to Kallichore over handshake socket ${brokerSocket}: ${summarizeError(err)}`,
                    vscode.LogLevel.Warning,
                );
            }
        }

        // Check the POSITRON_SUPERVISOR_CONNECTION_FILE environment variable to
        // see if we're trying to connect to a legacy pre-0.1.67 server.
        //
        // In web/server mode, the server is started concurrently with the node
        // server, and its connection details are passed to Positron via an
        // environment variable that points to a connection file.
        const connectionFile = process.env['POSITRON_SUPERVISOR_CONNECTION_FILE'];
        if (connectionFile) {
            if (fs.existsSync(connectionFile)) {
                this.log(
                    `Using connection file from ` +
                        `POSITRON_SUPERVISOR_CONNECTION_FILE: ${connectionFile}`,
                    vscode.LogLevel.Debug,
                );
                try {
                    const connectionContents = JSON.parse(fs.readFileSync(connectionFile, 'utf8'));
                    if (await this.reconnect(connectionContents)) {
                        this.log(
                            `Connected to previously established supervisor.`,
                            vscode.LogLevel.Debug,
                        );
                        return;
                    }
                    // No action if connection does not work; we will start a new
                    // server.
                } catch (err) {
                    // Non-fatal. We can still start a new server if the connection file
                    // is invalid.
                    this.log(
                        `Error connecting to Kallichore (${connectionFile}): ${summarizeError(err)}`,
                        vscode.LogLevel.Warning,
                    );
                }
            } else {
                // Non-fatal, but not expected.
                this.log(
                    `Connection file named in ` +
                        `POSITRON_SUPERVISOR_CONNECTION_FILE does not exist: ${connectionFile}`,
                    vscode.LogLevel.Warning,
                );
            }
        }

        // Check to see if there's a server already running for this workspace,
        // if reconnect is permitted.
        const serverState = this._reconnect ? await this.loadServerState() : undefined;

        // If there is, and we can reconnect to it, do so
        if (serverState) {
            try {
                if (await this.reconnect(serverState)) {
                    // Successfully reconnected
                    return;
                } else {
                    // Did not reconnect; start a new server. This isn't
                    // necessarily an error condition since we always try to
                    // reconnect to the server saved in the state, and it's
                    // normal for it to have exited if this is a new Positron
                    // session.
                    const connectionInfo =
                        serverState.base_path ||
                        (serverState.socket_path ? `socket:${serverState.socket_path}` : '') ||
                        (serverState.named_pipe ? `pipe:${serverState.named_pipe}` : '');
                    this.log(
                        `Could not reconnect to Kallichore server ` +
                            `at ${connectionInfo}. Starting a new server`,
                        vscode.LogLevel.Debug,
                    );
                }
            } catch (err) {
                const connectionInfo =
                    serverState.base_path ||
                    (serverState.socket_path ? `socket:${serverState.socket_path}` : '') ||
                    (serverState.named_pipe ? `pipe:${serverState.named_pipe}` : '');
                this.log(
                    `Failed to reconnect to Kallichore server ` +
                        ` at ${connectionInfo}: ${getErrorMessage(err)}. Starting a new server.`,
                    vscode.LogLevel.Warning,
                );
            }
        }

        // Get the path to the Kallichore server binary. This will throw an
        // error if the server binary cannot be found.
        const shellPath = this.getKallichorePath();
        this.log(`Starting Kallichore executable ${shellPath}`, vscode.LogLevel.Info);

        // Create a server session ID (8 characters)
        const sessionId = `${createUniqueId()}-${process.pid}`;

        // Kallichore 0.1.67 reports connection details over a client-owned,
        // one-shot socket. The bearer token therefore never touches disk.
        const handshake = await HandshakeSocket.create(`kallichore-${sessionId}`);
        this._disposables.push(handshake);
        this.log(
            `Listening for supervisor handshake on ${handshake.socketPath}`,
            vscode.LogLevel.Debug,
        );

        // Start a timer so we can track server startup time
        const startTime = Date.now();

        // Consult configuration to see if we should show this terminal
        const config = vscode.workspace.getConfiguration('kernelSupervisor');
        const showTerminal = config.get<boolean>('showTerminal', false);
        const startupTimeout = config.get<number>('startupTimeout', 10) * 1000;

        const logDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kallichore-'));
        const logFile = path.join(logDir, 'server.log');
        const outFile = path.join(logDir, 'server.out.log');

        const shellArgs = [shellPath];

        // Get the log level from the configuration
        const logLevel = config.get<string>('logLevel') ?? 'warn';

        // Get the resource monitor settings from the configuration
        const resourcePollInterval = config.get<number>('resourceUsagePollInterval', 1000);
        const resourceIncludeChildren = config.get<boolean>('resourceUsageIncludeChildren', true);

        // Add the path to Kallichore itself
        shellArgs.push(
            ...[
                '--log-level',
                logLevel,
                '--log-file',
                logFile,
                '--handshake-socket',
                handshake.socketPath,
                '--resource-sample-interval',
                resourcePollInterval.toString(),
            ],
        );
        if (!resourceIncludeChildren) {
            shellArgs.push('--resource-include-children', 'false');
        }

        // Add transport option
        if (this._transport === KallichoreTransport.TCP) {
            // Use TCP transport
            shellArgs.push('--transport', 'tcp');
            this.log(`Using TCP transport`, vscode.LogLevel.Debug);
        } else if (this._transport === KallichoreTransport.UnixSocket) {
            // Use Unix socket transport
            shellArgs.push('--transport', 'socket');
            this.log(`Using Unix socket transport`, vscode.LogLevel.Debug);
        } else if (this._transport === KallichoreTransport.NamedPipe) {
            // Use named pipe transport
            shellArgs.push('--transport', 'named-pipe');
            this.log(`Using named pipe transport`, vscode.LogLevel.Debug);
        } else {
            // Fallback - this shouldn't happen with the current enum values
            this.log(
                `Unknown transport type '${this._transport}', using default`,
                vscode.LogLevel.Warning,
            );
        }

        // Set the idle shutdown hours from the configuration. This is used to
        // determine how long to wait before shutting down the server when
        // idle.
        const idleShutdownHours = this.getShutdownHours();
        if (idleShutdownHours >= 0) {
            shellArgs.push('--idle-shutdown-hours', idleShutdownHours.toString());
        }

        // Process ownership is independent of the optional terminal display. The
        // launcher's lease survives a reload and reclaims an unclaimed default
        // server after the reconnection grace period.
        this._processLease?.dispose();
        let launched: ReturnType<typeof launchSupervisorProcess>;
        try {
            await fs.promises.writeFile(logFile, '', { mode: 0o600, flag: 'wx' });
            launched = launchSupervisorProcess(
                this._context.extensionPath,
                shellArgs,
                outFile,
                () => !this.serverSharesApplicationLifetime(),
                (error) =>
                    this.log(
                        `Supervisor launcher: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Warning,
                    ),
            );
        } catch (error) {
            await fs.promises.rm(logDir, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        }
        this._processLease = launched.lease;
        this._launcherProcess = launched.child;
        this._terminal?.dispose();
        this._terminal = undefined;
        let exited = false;
        launched.child.once('error', () => {
            exited = true;
        });
        launched.child.once('exit', () => {
            exited = true;
        });
        if (showTerminal) {
            this._terminal = createSupervisorLogTerminal(outFile);
        }
        let processId = launched.child.pid;
        const supervisorStartTime = Date.now();

        let lastOutput = '';
        let awaitingStartup = true;
        const readServerOutput = (): string => {
            try {
                if (fs.existsSync(outFile)) {
                    const fd = fs.openSync(outFile, 'r');
                    try {
                        const size = fs.fstatSync(fd).size;
                        const buffer = Buffer.alloc(Math.min(16 * 1024, size));
                        const count = fs.readSync(
                            fd,
                            buffer,
                            0,
                            buffer.length,
                            size - buffer.length,
                        );
                        if (count) {
                            return `; output:\n\n${redactLaunchText(buffer.toString('utf8', 0, count))}`;
                        }
                    } finally {
                        fs.closeSync(fd);
                    }
                }
            } catch (err) {
                this.log(
                    `Error reading supervisor output file ${outFile}: ${getErrorMessage(err)}`,
                    vscode.LogLevel.Warning,
                );
            }
            return lastOutput;
        };

        // The detached launcher may outlive the extension host. Only reclaim
        // its logs when it closes, retaining startup diagnostics for the poller.
        launched.child.once('close', () => {
            if (awaitingStartup) {
                lastOutput = readServerOutput();
            }
            void fs.promises.rm(logDir, { recursive: true, force: true }).catch((error) => {
                this.log(
                    `Could not remove server logs: ${getErrorMessage(error)}`,
                    vscode.LogLevel.Debug,
                );
            });
        });

        let rejectOnExit!: (err: Error) => void;
        const processExited = new Promise<never>((_, reject) => {
            rejectOnExit = reject;
        });
        const exitPoller = setInterval(() => {
            if (!exited && processId) {
                try {
                    process.kill(processId, 0);
                } catch {
                    exited = true;
                }
            }
            if (exited) {
                clearInterval(exitPoller);
                rejectOnExit(
                    new Error(
                        `The supervisor process exited unexpectedly during startup${readServerOutput()}`,
                    ),
                );
            }
        }, 100);
        exitPoller.unref?.();

        let connectionData: KallichoreServerState;
        try {
            connectionData = await Promise.race([handshake.payload(startupTimeout), processExited]);
        } catch (err) {
            const base = getErrorMessage(err);
            const message = base.includes('output:') ? base : base + readServerOutput();
            this.log(message, vscode.LogLevel.Error);
            if (launched.child.connected) {
                launched.child.send({ kind: 'stop' });
            }
            launched.lease.dispose();
            throw new Error(message);
        } finally {
            clearInterval(exitPoller);
            handshake.dispose();
        }

        if (this._disposed) {
            if (launched.child.connected) {
                launched.child.send({ kind: 'stop' });
            }
            launched.lease.dispose();
            throw new vscode.CancellationError();
        }
        await configureSupervisorProcess(launched.child, connectionData);
        connectionData.launcher_lease_path = launched.lease.leasePath;

        let basePath = '';
        let serverPort = 0;
        if (connectionData.base_path) {
            basePath = connectionData.base_path;
            serverPort = connectionData.port || 0;
            this.log(`Received TCP connection information: ${basePath}`, vscode.LogLevel.Debug);
        } else if (connectionData.socket_path) {
            basePath = `http://unix:${connectionData.socket_path}:`;
            this.log(
                `Received domain socket connection information: ${connectionData.socket_path}`,
                vscode.LogLevel.Debug,
            );
        } else if (connectionData.named_pipe) {
            basePath = `http://npipe:${connectionData.named_pipe}:`;
            this.log(
                `Received named pipe connection information: ${connectionData.named_pipe}`,
                vscode.LogLevel.Debug,
            );
        } else {
            throw new Error('Handshake payload missing base_path, socket_path, and named_pipe');
        }

        // Create a bearer auth object with the token
        const bearerToken = connectionData.bearer_token;
        this.refreshServerState(connectionData);

        // List the sessions to verify that the server is up. The process is
        // alive for a few milliseconds (or more, on slower systems) before the
        // HTTP server is ready, so we may need to retry a few times.
        let serverStatus: ServerStatus;
        try {
            serverStatus = await pollServerStatusUntilReady(
                async () => (await this._api.api.serverStatus()).data,
                {
                    timeoutMs: startupTimeout,
                    startedAt: supervisorStartTime,
                    isProcessExited: () => exited,
                    onRetry: (err, attempt, elapsed) => {
                        const code = (err as { code?: unknown })?.code;
                        if (code === 'ETIMEDOUT') {
                            this.log(
                                `Request for server status timed out; retrying (attempt ${attempt}, ${elapsed}ms)`,
                                vscode.LogLevel.Warning,
                            );
                        } else if (attempt % 5 === 0) {
                            this.log(
                                `Waiting for Kallichore server to start (attempt ${attempt}, ${elapsed}ms)`,
                                vscode.LogLevel.Trace,
                            );
                        }
                    },
                },
            );
        } catch (err) {
            if (err instanceof ServerStatusPollingTimeoutError) {
                const message = err.message + readServerOutput();
                this.log(message, vscode.LogLevel.Error);
                throw new Error(message);
            }
            if (exited) {
                throw err;
            }
            this.log(
                `Failed to get initial server status from Kallichore; ` +
                    `server may not be running or may not be ready. Check the terminal for errors. ` +
                    `Error: ${formatErrorForLogging(err)}`,
                vscode.LogLevel.Error,
            );
            throw err;
        }

        this.log(
            `Kallichore ${serverStatus.version} server online with ${serverStatus.sessions} sessions`,
        );

        // The handshake identifies the actual server rather than its launcher.
        if (processId !== serverStatus.process_id) {
            this.log(
                `Running as pid ${serverStatus.process_id} (launcher pid ${processId})`,
                vscode.LogLevel.Debug,
            );
            processId = serverStatus.process_id;
        }

        awaitingStartup = false;
        this.reportServerVersion(serverStatus.version, shellPath);

        this.log(`Kallichore server started in ${Date.now() - startTime}ms`);

        // Begin streaming the logs (cleaning up any existing streamer)
        if (this._logStreamer) {
            this._logStreamer.dispose();
        }
        this._logStreamer = new LogStreamer(this._log, logFile);
        this._logStreamer.watch().then(() => {
            this.log(
                `Streaming Kallichore server logs from ${logFile} (log level: ${logLevel})`,
                vscode.LogLevel.Debug,
            );
        });

        // Save the live server before allowing sessions to use its MCP identity.

        const state: KallichoreServerState = {
            // Save the constructed basePath for API usage
            base_path: this._api.basePath,
            port: serverPort,
            server_path: shellPath,
            server_pid: processId || 0,
            bearer_token: bearerToken,
            log_path: logFile,
            launcher_lease_path: launched.lease.leasePath,
            server_id: serverStatus.server_id,
            transport: this._api.transport,
            // For domain sockets, also save the original socket_path from connection data
            socket_path:
                connectionData?.socket_path ||
                (isDomainSocketPath(basePath)
                    ? extractSocketPath(basePath) || undefined
                    : undefined),
            // For named pipes, also save the original named_pipe from connection data
            named_pipe:
                connectionData?.named_pipe ||
                (isNamedPipePath(basePath) ? extractPipeName(basePath) || undefined : undefined),
        };

        // Keep the finalized state (including the live server identity) in the
        // active API instance as well as in reconnect storage.
        this.refreshServerState(state);

        // Save the server state for reconnect if enabled
        if (this._reconnect) {
            await this.saveServerState(state);
        }

        await KallichoreInstances.recordSupervisor(this.getWorkspaceName(), state);
        if (serverStatus.mcp !== undefined) {
            await this._mcp.attach(this._api.api, state);
        }
        if (launched.child.connected) {
            launched.child.disconnect();
        }
        this._launcherProcess = undefined;
        this._started.open();
    }

    private stopPendingLauncher(): void {
        const child = this._launcherProcess;
        this._launcherProcess = undefined;
        if (child?.connected) {
            child.send({ kind: 'stop' }, () => {
                if (child.connected) {
                    child.disconnect();
                }
            });
        }
    }

    /**
     * Save the current server state for reconnect.
     *
     * @param state The server state to save, or undefined to clear the saved state.
     */
    private async saveServerState(state: KallichoreServerState | undefined): Promise<void> {
        await saveServerStateToTier(
            this.useEphemeralState(),
            this._ephemeralState,
            this._context.workspaceState,
            state,
        );
    }

    /**
     * Load the current server state for reconnect.
     *
     * @returns The saved server state, or undefined if not found.
     */
    private async loadServerState(): Promise<KallichoreServerState | undefined> {
        const ephemeral = this._ephemeralState.get<KallichoreServerState>(KALLICHORE_STATE_KEY);
        const persistent =
            this._context.workspaceState.get<KallichoreServerState>(KALLICHORE_STATE_KEY);
        return selectServerState(this.useEphemeralState(), ephemeral, persistent);
    }

    private useEphemeralState(): boolean {
        const config = vscode.workspace.getConfiguration('kernelSupervisor');
        const shutdownTimeout = config.get<string>('shutdownTimeout', 'immediately');
        return !isReconnectTarget(vscode.env.uiKind, shutdownTimeout);
    }

    /** Returns whether the connected server should exit with the application. */
    private serverSharesApplicationLifetime(): boolean {
        const config = vscode.workspace.getConfiguration('kernelSupervisor');
        const shutdownTimeout = config.get<string>('shutdownTimeout', 'immediately');
        return sharesApplicationLifetime(vscode.env.uiKind, shutdownTimeout);
    }

    private async migrateServerState(): Promise<void> {
        const state = await this.loadServerState();
        if (state) {
            await this.saveServerState(state);
        }
    }

    /***
     * Get the number of hours to wait before shutting down the server when idle.
     *
     * Special values:
     * 0  Shut down immediately after the last session becomes idle, with a 30 minute
     *      grace period.
     * -1 Let the server run indefinitely.
     */
    getShutdownHours(): number {
        // In web mode, never set an idle timeout since the server is expected to
        // be running for long periods of time.
        if (vscode.env.uiKind === vscode.UIKind.Web) {
            return -1;
        }

        // In other modes, get the shutdown timeout from the configuration.
        const config = vscode.workspace.getConfiguration('kernelSupervisor');
        const shutdownTimeout = config.get<string>('shutdownTimeout', 'immediately');

        // Compute the appropriate value for the idle shutdown hours setting.
        //
        // This setting is primarily used in Remote SSH mode to allow kernel
        // sessions to persist even when Positron itself is closed. In this
        // scenario, we want keep the sessions alive for a period of time so
        // they are still running when the user reconnects to the remote host,
        // but we don't want them to run forever (unless the user wants to and
        // understands the implications).
        if (shutdownTimeout === 'immediately') {
            // In desktop mode, when not persisting sessions, set the idle
            // timeout to 1 hour. This is a defensive move since we generally
            // expect the server to exit when the enclosing terminal closes;
            // the 1 hour idle timeout ensures that it will eventually exit if
            // the process is orphaned for any reason.
            if (vscode.env.uiKind === vscode.UIKind.Desktop) {
                return 1;
            }

            // In web mode, we do not set an idle timeout at all by default,
            // since it is normal for the front end to be disconnected for long
            // periods of time.
        } else if (shutdownTimeout === 'when idle') {
            // Set the idle timeout to 0 hours, which causes the server to exit
            // 30 seconds after the last session becomes idle.
            return 0;
        } else if (shutdownTimeout !== 'indefinitely') {
            // All other values of this setting are numbers that we can pass
            // directly to the supervisor.
            try {
                // Attempt to parse the value as an integer
                const hours = parseInt(shutdownTimeout, 10);
                return hours;
            } catch (err) {
                // Should never happen since we provide all the values, but log
                // it if it does.
                this.log(
                    `Invalid hour value for kernelSupervisor.shutdownTimeout: '${shutdownTimeout}'; persisting sessions indefinitely`,
                    vscode.LogLevel.Warning,
                );
            }
        }

        return -1;
    }

    /**
     * Attempt to reconnect to a Kallichore server that was previously running.
     *
     * @param serverState The state of the server to reconnect to.
     * @returns True if the server was successfully reconnected, false if the
     *  server was not running.
     * @throws An error if the server was running but could not be reconnected.
     */
    async reconnect(serverState: KallichoreServerState): Promise<boolean> {
        // Check to see if the pid is still running
        const pid = serverState.server_pid;
        if (pid) {
            try {
                process.kill(pid, 0);
            } catch (err) {
                this.log(`Kallichore server PID ${pid} is not running`, vscode.LogLevel.Debug);
                return false;
            }
        }

        // Clear logs from previous connection; since we don't maintain our
        // position in the log file, we'll wind up with duplicate logs after
        // reconnecting.
        this._log.clear();
        const connectionInfo =
            serverState.base_path ||
            (serverState.socket_path ? `socket:${serverState.socket_path}` : '') ||
            (serverState.named_pipe ? `npipe:${serverState.named_pipe}` : '');
        this.log(`Reconnecting to Kallichore server at ${connectionInfo} (PID ${pid})`);

        // Re-establish the bearer token
        this.refreshServerState(serverState);

        // Re-establish the log stream
        if (this._logStreamer) {
            this._logStreamer.dispose();
        }
        this._logStreamer = new LogStreamer(this._log, serverState.log_path);
        this._logStreamer.watch().then(() => {
            this.log(
                `Streaming Kallichore server logs at ${serverState.log_path}`,
                vscode.LogLevel.Debug,
            );
        });

        const status = await this._api.api.serverStatus();
        if (isServerIdentityStale(serverState.server_id, status.data.server_id)) {
            this.log(
                `Refusing to reconnect: saved server ID ${serverState.server_id} does not match ` +
                    `the server at ${connectionInfo} (${status.data.server_id})`,
                vscode.LogLevel.Warning,
            );
            return false;
        }
        if (!serverState.server_id && status.data.server_id) {
            // Migrate connection state written by Kallichore versions older than 0.1.66.
            serverState.server_id = status.data.server_id;
            if (this._reconnect) {
                await this.saveServerState(serverState);
            }
        }
        if (serverState.launcher_lease_path && fs.existsSync(serverState.launcher_lease_path)) {
            this._processLease?.dispose();
            this._processLease = new SupervisorProcessLease(
                serverState.launcher_lease_path,
                () => !this.serverSharesApplicationLifetime(),
                (error) =>
                    this.log(
                        `Supervisor lease: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Warning,
                    ),
            );
        } else {
            this.log(
                'Reconnected to a supervisor without a process lease; restart the supervisor to enable terminal-independent lifetime management.',
                vscode.LogLevel.Warning,
            );
        }
        this.log(
            `Kallichore ${status.data.version} server reconnected with ${status.data.sessions} sessions`,
        );
        this.reportServerVersion(status.data.version, serverState.server_path || connectionInfo);

        // Update the idle timeout from settings if we aren't in web mode
        // (in web mode, no idle timeout is used)
        if (vscode.env.uiKind !== vscode.UIKind.Web) {
            this.updateIdleTimeout();
        }

        // Update the resource usage poll interval from settings
        this.updateResourceMonitorConfig();

        // Mark this a restored server
        this._newSupervisor = false;

        await KallichoreInstances.recordSupervisor(this.getWorkspaceName(), serverState);
        if (status.data.mcp !== undefined) {
            await this._mcp.attach(this._api.api, serverState);
        }
        this._started.open();

        return true;
    }

    /**
     * Called when server connection information changes, to update the API
     * object and propagate the new API to all existing sessions.
     *
     * @param state The new server state
     */
    refreshServerState(state: KallichoreServerState) {
        // Update the API object with the new connection information
        this._api.loadState(state);

        // Update all existing sessions with the new API object
        for (const session of this._sessions) {
            session.refreshApi(this._api.api);
        }
    }

    /**
     * Update the idle timeout on the server. This is used to set the idle
     * timeout on a server that has already started.
     */
    async updateIdleTimeout() {
        const timeout = this.getShutdownHours();
        try {
            await this._api.api.setServerConfiguration({
                idle_shutdown_hours: timeout,
            });
        } catch (err) {
            this.log(
                `Failed to update idle timeout: ${summarizeError(err)}`,
                vscode.LogLevel.Warning,
            );
        }
    }

    /**
     * Update resource monitor settings on an already running server.
     */
    async updateResourceMonitorConfig() {
        const config = vscode.workspace.getConfiguration('kernelSupervisor');
        const resourcePollInterval = config.get<number>('resourceUsagePollInterval', 1000);
        const resourceIncludeChildren = config.get<boolean>('resourceUsageIncludeChildren', true);
        try {
            await this._api.api.setServerConfiguration({
                resource_sample_interval_ms: resourcePollInterval,
                resource_include_children: resourceIncludeChildren,
            });
        } catch (err) {
            this.log(
                `Failed to update resource monitor settings ` +
                    `(interval ${resourcePollInterval}, children ${resourceIncludeChildren}): ${summarizeError(err)}`,
                vscode.LogLevel.Warning,
            );
        }
    }

    /**
     * Start a long-running task that sends a heartbeat to the Kallichore server
     * every 20 seconds. This is used to notify the server that we're connected,
     * even if no sessions are currently running.
     */
    async startClientHeartbeat() {
        // Wait for the server to start before starting the heartbeat loop
        await this._started.wait();
        if (this._disposed) {
            return;
        }

        // Get the PID of the current process to use for the heartbeat
        const pid = process.pid;
        const heartbeatPayload: ClientHeartbeat = {
            process_id: pid,
        };

        // Begin the heartbeat loop
        const interval = setInterval(() => {
            if (this._started.isOpen()) {
                // The server is still started; send a heartbeat
                this._api.api.clientHeartbeat(heartbeatPayload).catch(async (err) => {
                    if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
                        // We thought the server was online, but ECONNREFUSED or
                        // ENOENT suggests that it isn't. See if the server has
                        // exited between heartbeats.
                        this.log(
                            `Connection refused while attempting to send heartbeat;` +
                                `checking server status`,
                            vscode.LogLevel.Warning,
                        );
                        await this.testServerExited();
                    } else {
                        this.log(
                            `Failed to send client heartbeat: ` + summarizeError(err),
                            vscode.LogLevel.Warning,
                        );
                    }
                });
            } else {
                // If the server is no longer started, stop this interval task
                // and start a new one when (or if) the server starts again.
                clearInterval(interval);
                setTimeout(async () => {
                    if (!this._disposed) {
                        void this.startClientHeartbeat();
                    }
                }, 0);
            }
        }, 20000);
        interval.unref();
        this._disposables.push(new vscode.Disposable(() => clearInterval(interval)));
    }

    /**
     * Create a new session for a Jupyter-compatible kernel.
     *
     * @param runtimeMetadata The metadata for the associated language runtime
     * @param sessionMetadata The metadata for this specific kernel session
     * @param kernel The Jupyter kernel spec for the kernel to be started
     * @param dynState The kernel's initial dynamic state
     * @param _extra Extra functionality for the kernel
     *
     * @returns A promise that resolves to the new session
     * @throws An error if the session cannot be created
     */
    async createSession(
        runtimeMetadata: positron.LanguageRuntimeMetadata,
        sessionMetadata: positron.IRuntimeSessionMetadata,
        kernel: JupyterKernelSpec,
        dynState: positron.LanguageRuntimeDynState,
        _extra?: JupyterKernelExtra | undefined,
    ): Promise<JupyterLanguageRuntimeSession> {
        // Ensure the server is started before trying to create the session
        await this.ensureStarted();

        // Create the session object
        const session = new KallichoreSession(
            sessionMetadata,
            runtimeMetadata,
            dynState,
            this._api.api,
            this._api.transport,
            async () => {
                await this.testServerExited();
            },
            true,
            _extra,
        );

        this.log(`Creating session: ${sessionMetadata.sessionId}`, vscode.LogLevel.Debug);

        // Create the session on the server. We allow this to retry once if the server isn't started yet.
        let retried = false;
        while (true) {
            try {
                if (!this._mcp.connection) {
                    await this._mcp.sync();
                }
                await session.create(kernel, this._mcp.connection?.workspaceId);
                break;
            } catch (err) {
                // If the connection was refused, check the server status; this
                // suggests that the server may have exited
                if (
                    (err.code === 'ECONNREFUSED' ||
                        err.code === 'ENOENT' ||
                        isUnauthorizedError(err)) &&
                    !retried
                ) {
                    this.log(
                        `Could not authenticate or connect while attempting to create session; checking server status`,
                        vscode.LogLevel.Warning,
                    );
                    await this.testServerExited();

                    // If the open barrier is now open, we can retry the
                    // session creation once.
                    if (this._started.isOpen()) {
                        session.refreshApi(this._api.api);
                        retried = true;
                        continue;
                    }
                }

                this._logDetailedError(
                    `Failed to create session '${sessionMetadata.sessionId}'`,
                    err,
                );

                // This session was never published. Release its private streams and channels.
                session.dispose();
                throw new Error(redactLaunchText(summarizeError(err)));
            }
        }

        // Save the session now that it has been created on the server
        this.addDisconnectHandler(session);
        this._sessions.push(session);
        this._mcp.notifySessionsChanged();

        return session;
    }

    /**
     * Adds a disconnect handler to a session that will check the server status
     * when the session's websocket disconnects.
     *
     * @param session The session to add the disconnect handler to
     */
    private addDisconnectHandler(session: KallichoreSession) {
        let wasExited = session.runtimeState === positron.RuntimeState.Exited;
        this._disposables.push(
            session.onDidChangeRuntimeState((state) => {
                const isExited = state === positron.RuntimeState.Exited;
                if (isExited !== wasExited) {
                    wasExited = isExited;
                    this._mcp.notifySessionsChanged();
                }
            }),
        );
        this._disposables.push(
            session.disconnected.event(async (evt: DisconnectedEvent) => {
                if (this._stopping) {
                    return;
                }
                if (evt.reason === DisconnectReason.Unknown) {
                    // The websocket disconnected while the session was still
                    // running. This could signal a problem with the supervisor; we
                    // should see if it's still running.
                    this.log(
                        `Session '${session.metadata.sessionId}' disconnected ` +
                            `while in state '${evt.state}'. This is unexpected; checking server status.`,
                        vscode.LogLevel.Warning,
                    );

                    // If the server did not exit, and the session also appears to
                    // still be running, try to reconnect the websocket. It's
                    // possible the connection just got dropped or interrupted.
                    const exited = await this.testServerExited();
                    if (
                        !exited &&
                        !this._stopping &&
                        session.runtimeState !== positron.RuntimeState.Exited
                    ) {
                        this.log(
                            `The server is still running; attempting to reconnect to session ${session.metadata.sessionId}`,
                            vscode.LogLevel.Debug,
                        );
                        try {
                            await withTimeout(
                                session.connect(),
                                2000,
                                `Timed out reconnecting to session ${session.metadata.sessionId}`,
                            );
                            this.log(
                                `Successfully restored connection to  ${session.metadata.sessionId}`,
                                vscode.LogLevel.Debug,
                            );
                        } catch (err) {
                            // The session could not be reconnected; mark it as
                            // offline and explain to the user what happened.
                            const errorMessage = summarizeError(err);
                            session.markOffline(
                                'Lost connection to the session WebSocket event stream and could not restore it: ' +
                                    errorMessage,
                            );
                            vscode.window.showErrorMessage(
                                vscode.l10n.t(
                                    'Unable to re-establish connection to {0}: {1}',
                                    session.metadata.sessionId,
                                    errorMessage,
                                ),
                            );
                        }
                    }
                } else if (evt.reason === DisconnectReason.Transferred) {
                    this.log(
                        `Session '${session.metadata.sessionId}' disconnected ` +
                            `because another client connected to it.`,
                        vscode.LogLevel.Warning,
                    );
                    if (!this._showingDisconnectedWarning) {
                        this._showingDisconnectedWarning = true;
                        try {
                            await positron.window.showSimpleModalDialogMessage(
                                vscode.l10n.t('Interpreters Disconnected'),
                                vscode.l10n.t(
                                    'This Positron session has been opened in another window. ' +
                                        'As a result, interpreters have been disconnected in the current window. Reload this window to reconnect to your sessions.',
                                ),
                                vscode.l10n.t('Continue'),
                            );
                        } finally {
                            this._showingDisconnectedWarning = false;
                        }
                    }
                }
            }),
        );
    }

    /**
     * Tests the server after a session disconnects, or after an RPC fails with
     * ECONNREFUSED or ENOENT, to see if it is still running.  If it isn't,
     * marks all sessions as exited and restarts the server.
     *
     * Consider: This only tests the server's local process ID, not the server
     * itself.  We can't use this technique on a remote server, and it doesn't
     * handle the case where the server process is running but it's become
     * unresponsive.
     *
     * @returns A promise that resolves when the server has been confirmed to
     * be running or has been restarted. Resolves with `true` if the server did
     * in fact exit, `false` otherwise.
     */
    private async testServerExited(): Promise<boolean> {
        // An intentional stop must not trigger automatic recovery or socket reconnection.
        if (this._stopping) {
            return true;
        }
        // If we're currently starting, it doesn't make sense to test the
        // server status since we're already in the process of starting it.
        if (this._starting) {
            await this._starting.promise;
            return false;
        }

        // Load the server state so we can check the process ID
        const serverState = this._api.state;

        // If there's no server state, return as we can't check its status
        if (!serverState) {
            this.log(
                `No Kallichore server state found; cannot test server process`,
                vscode.LogLevel.Debug,
            );
            return false;
        }

        // Test the process ID to see if the server is still running.
        // If we have no process ID, we can't check the server status, so we
        // presume it's running to be safe.
        let serverRunning = true;
        if (serverState.server_pid) {
            try {
                process.kill(serverState.server_pid, 0);
                this.log(
                    `Kallichore server PID ${serverState.server_pid} is still running`,
                    vscode.LogLevel.Debug,
                );
            } catch (err) {
                this.log(
                    `Kallichore server PID ${serverState.server_pid} is not running`,
                    vscode.LogLevel.Warning,
                );
                serverRunning = false;
            }
        }

        // PIDs can be reused and a socket/port can be rebound by another process.
        // Kallichore 0.1.66+ exposes a stable instance ID so that we do not send a
        // saved bearer token or session operations to the wrong server.
        if (serverRunning && serverState.server_id) {
            try {
                const status = await this._api.api.serverStatus();
                if (isServerIdentityStale(serverState.server_id, status.data.server_id)) {
                    this.log(
                        `Kallichore server identity changed from ${serverState.server_id} to ${status.data.server_id}; treating the saved server as exited`,
                        vscode.LogLevel.Warning,
                    );
                    serverRunning = false;
                }
            } catch (err) {
                if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
                    serverRunning = false;
                } else {
                    this.log(
                        `Could not verify Kallichore server identity: ${summarizeError(err)}`,
                        vscode.LogLevel.Warning,
                    );
                }
            }
        }

        if (this._stopping) {
            return true;
        }
        // The server is still running; nothing to do
        if (serverRunning) {
            return false;
        }

        this._mcp.detach();
        // The server has exited. Remove its record from the instances
        await KallichoreInstances.removeByPid(serverState.server_pid);

        // Clean up the state so we don't try to reconnect to a server that
        // isn't running.
        if (this._reconnect) {
            await this.saveServerState(undefined);
        }

        // We need to mark all sessions as exited since (at least right now)
        // they cannot live without the supervisor.
        let hadAbend = false;
        for (const session of this._sessions) {
            if (session.runtimeState !== positron.RuntimeState.Exited) {
                hadAbend = true;
                this.log(
                    `Marking session ${session.metadata.sessionId} as exited because the server is no longer running`,
                    vscode.LogLevel.Warning,
                );
                session.markExited(1, positron.RuntimeExitReason.Error);
            }
        }

        // Forget the sessions; they will not exist on the new server.
        this._sessions.length = 0;

        // Stop streaming the logs from the old server
        if (this._logStreamer) {
            this._logStreamer.dispose();
            this._logStreamer = undefined;
        }

        // Reset the start barrier and start the server again.
        this._starting = undefined;
        this._started = new Barrier();
        try {
            // Start the server again
            await this.ensureStarted();

            // If any sessions were running, show a message to the user
            if (hadAbend) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t(
                        'The process supervising the interpreters has exited unexpectedly and was automatically restarted. You may need to start your interpreter again.',
                    ),
                );
            }
        } catch (err) {
            vscode.window.showInformationMessage(
                vscode.l10n.t(
                    'The process supervising the interpreters has exited unexpectedly and could not automatically restarted: ' +
                        err,
                ),
            );
        }

        // The server did exit.
        return true;
    }

    /**
     * Validate an existing session for a Jupyter-compatible kernel.
     */
    async validateSession(sessionId: string): Promise<boolean> {
        // Wait for the server to start if it's not already running
        await this.ensureStarted();

        // If we started a new server instance, no sessions will be running, so
        // save the round trip and just return false.
        if (this._newSupervisor) {
            return false;
        }
        try {
            // Get the session status from the server
            const session = await this._api.api.getSession(sessionId);

            // The session is valid if it's in one of the running states (i.e.
            // not 'never started' or 'exited').
            //
            // Consider: This creates an edge case for sessions that exit
            // naturally before the idle shutdown timeout has expired. Those
            // sessions will be considered invalid, so Positron will not
            // reconnect to them and there will be no way to see any output
            // they emitted between the time Positron was closed and the time
            // the session exited.
            const status = session.data.status;
            return status !== Status.Exited && status !== Status.Uninitialized;
        } catch (e) {
            // Swallow errors; we're just checking to see if the session is
            // alive.
            if (isAxiosError(e) && e.status === 404) {
                // This is the expected error if the session is not found
                return false;
            }

            // Other errors are unexpected; log them and return false
            this.log(
                `Error validating session ${sessionId}: ${summarizeError(e)}`,
                vscode.LogLevel.Warning,
            );
        }

        return false;
    }

    /**
     * Restores (reconnects to) an already running session on the Kallichore
     * server.
     *
     * @param runtimeMetadata The metadata for the associated language runtime
     * @param sessionMetadata The metadata for the session to be restored
     * @param dynState The kernel's initial dynamic state
     * @returns The restored session
     */
    async restoreSession(
        runtimeMetadata: positron.LanguageRuntimeMetadata,
        sessionMetadata: positron.IRuntimeSessionMetadata,
        dynState: positron.LanguageRuntimeDynState,
    ): Promise<JupyterLanguageRuntimeSession> {
        // Ensure the server is started before trying to restore the session
        await this.ensureStarted();

        return new Promise<JupyterLanguageRuntimeSession>((resolve, reject) => {
            this._api.api
                .getSession(sessionMetadata.sessionId)
                .then(async (response) => {
                    // Make sure the session is still running; it may have exited
                    // while we were disconnected.
                    const kcSession = response.data;
                    if (kcSession.status === Status.Exited) {
                        this.log(
                            `Attempt to reconnect to session ${sessionMetadata.sessionId} failed because it is no longer running`,
                            vscode.LogLevel.Warning,
                        );
                        reject(`Session (${sessionMetadata.sessionId}) is no longer running`);
                        return;
                    }

                    // Create the session object
                    const session = new KallichoreSession(
                        sessionMetadata,
                        runtimeMetadata,
                        {
                            sessionName: dynState.sessionName,
                            continuationPrompt: kcSession.continuation_prompt,
                            inputPrompt: kcSession.input_prompt,
                        },
                        this._api.api,
                        this._api.transport,
                        async () => {
                            await this.testServerExited();
                        },
                        false,
                    );

                    // Restore the session from the server
                    try {
                        session.restore(kcSession);
                    } catch (err) {
                        this.log(
                            `Failed to restore session ${sessionMetadata.sessionId}: ${formatErrorForLogging(err)}`,
                            vscode.LogLevel.Error,
                        );
                        if (err.code === 'ECONNREFUSED') {
                            this.log(
                                `Connection refused while attempting to restore session; checking server status`,
                                vscode.LogLevel.Warning,
                            );
                            await this.testServerExited();
                        }
                        if (err.code === 'ENOENT') {
                            this.log(
                                `Socket/pipe not found while attempting to restore session; checking server status`,
                                vscode.LogLevel.Warning,
                            );
                            await this.testServerExited();
                        }
                        reject(err);
                    }
                    // Save the session
                    this.addDisconnectHandler(session);
                    this._sessions.push(session);
                    this._mcp.notifySessionsChanged();
                    resolve(session);
                })
                .catch((err) => {
                    if (isAxiosError(err)) {
                        const message = summarizeAxiosError(err);
                        this.log(
                            `Failed to reconnect to session ${sessionMetadata.sessionId}: ${message}`,
                            vscode.LogLevel.Error,
                        );
                        reject(message);
                        return;
                    }
                    this.log(
                        `Failed to reconnect to session ${sessionMetadata.sessionId}: ${formatErrorForLogging(err)}`,
                        vscode.LogLevel.Error,
                    );
                    reject(err);
                });
        });
    }

    /**
     * Gets the status of the Kallichore server.
     *
     * @returns The server status.
     */
    public async serverStatus(): Promise<ServerStatus> {
        const status = await this._api.api.serverStatus();
        return status.data;
    }

    /** Host-only connection snapshot; never pass this object to a Webview. */
    public getServerState(): KallichoreServerState | undefined {
        return this._started.isOpen() && this._api.state ? { ...this._api.state } : undefined;
    }

    public getSessionConnectionInfo(sessionId: string) {
        return this._sessions.find((session) => session.metadata.sessionId === sessionId)
            ?.connectionInfo;
    }

    /** Reattach an existing local session, preserving its process, metadata and clients. */
    public async reconnectSession(sessionId: string): Promise<void> {
        if (this._stopping || !this._started.isOpen()) {
            throw new Error('Supervisor is not available');
        }
        const session = this._sessions.find(
            (candidate) => candidate.metadata.sessionId === sessionId,
        );
        if (!session?.connectionInfo.canReconnect) {
            throw new Error('Session cannot be reconnected');
        }
        const api = this._api;
        const remote = (await api.api.getSession(sessionId, { timeout: 10000 })).data;
        const connection = session.connectionInfo;
        if (
            this._api !== api ||
            this._stopping ||
            !connection.canReconnect ||
            remote.status === Status.Exited ||
            (remote.connected && !connection.connected)
        ) {
            throw new Error('Session connection changed before reconnecting');
        }
        try {
            await session.connect(10000);
        } catch (error) {
            if (
                !this._stopping &&
                this._api === api &&
                session.runtimeState !== positron.RuntimeState.Exited
            ) {
                session.markOffline('Manual session reconnection failed');
            }
            this.log(
                `Session ${sessionId} reconnection failed: ${summarizeError(error)}`,
                vscode.LogLevel.Warning,
            );
            throw error;
        }
    }

    /**
     * Best-effort shutdown used when the application is quitting.
     * Detached supervisors are intentionally left running for reconnection.
     */
    async shutdownForQuit(): Promise<void> {
        if (!this.serverSharesApplicationLifetime() || !this._started.isOpen()) {
            return;
        }

        try {
            await this._api.api.shutdownServer({ timeout: 2000 });
            this.log('Requested Kallichore server shutdown on quit', vscode.LogLevel.Debug);
        } catch (err) {
            // Application teardown must not be blocked by a failed best-effort request.
            this.log(
                `Failed to shut down Kallichore server on quit: ${summarizeError(err)}`,
                vscode.LogLevel.Warning,
            );
        }

        if (this._terminal) {
            this._terminal.dispose();
            this._terminal = undefined;
        }
    }

    /**
     * Clean up the Kallichore server and all sessions. Note that this doesn't
     * actually remove the sessions from the server; it just disconnects them
     * from the API.
     */
    dispose() {
        this._disposed = true;
        this.stopPendingLauncher();
        this._processLease?.dispose();
        this._processLease = undefined;
        this._terminal?.dispose();
        this._terminal = undefined;
        this._mcp.dispose();
        // Dispose of each session
        this._sessions.forEach((session) => session.dispose());
        this._sessions.length = 0;

        // Dispose of the log streamer
        if (this._logStreamer) {
            this._logStreamer.dispose();
            this._logStreamer = undefined;
        }

        // Dispose of any other disposables
        this._disposables.forEach((disposable) => disposable.dispose());
    }

    /** Diagnose the live server, including reconnects and adjacent developer builds. */
    private reportServerVersion(actual: string, source: string): void {
        const expected = this._context.extension.packageJSON.positron.binaryDependencies.kallichore;
        this.log(
            `Kallichore version ${actual}; expected ${expected}; source ${source}`,
            actual === expected ? vscode.LogLevel.Debug : vscode.LogLevel.Warning,
        );
        if (actual !== expected) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t(
                    'Kallichore version {0} is unsupported (expected {1}). Executable or connection: {2}.',
                    actual,
                    expected,
                    source,
                ),
            );
        }
    }

    /**
     * Attempts to locate a copy of the Kallichore server binary.
     *
     * @returns A path to the Kallichore server binary.
     * @throws An error if the server binary cannot be found.
     */
    getKallichorePath(): string {
        // Get the name of the server binary for the current platform
        const serverBin = os.platform() === 'win32' ? 'kcserver.exe' : 'kcserver';

        // Look for locally built Debug or Release server binaries. If both exist, we'll use
        // whichever is newest. This is the location where the kernel is typically built
        // by developers, who have `positron` and `kallichore` directories side-by-side.
        let devBinary: string | undefined;
        const projectParent = path.dirname(this._context.extensionPath);
        const devDebugBinary = path.join(projectParent, 'kallichore', 'target', 'debug', serverBin);
        const devReleaseBinary = path.join(
            projectParent,
            'kallichore',
            'target',
            'release',
            serverBin,
        );
        const debugModified = fs.statSync(devDebugBinary, { throwIfNoEntry: false })?.mtime;
        const releaseModified = fs.statSync(devReleaseBinary, { throwIfNoEntry: false })?.mtime;

        if (debugModified) {
            devBinary =
                releaseModified && releaseModified > debugModified
                    ? devReleaseBinary
                    : devDebugBinary;
        } else if (releaseModified) {
            devBinary = devReleaseBinary;
        }
        if (devBinary) {
            this.log(
                `Loading Kallichore from disk in adjacent repository (${devBinary}). Make sure it's up-to-date.`,
                vscode.LogLevel.Debug,
            );
            return devBinary;
        }

        // Now try the default (embedded) kernel. This is where the kernel is placed in
        // development and release builds.
        const embeddedBinary = path.join(
            this._context.extensionPath,
            'resources',
            'kallichore',
            serverBin,
        );
        if (fs.existsSync(embeddedBinary)) {
            return embeddedBinary;
        }

        throw new Error(`Kallichore server not found (expected at ${embeddedBinary})`);
    }

    /**
     * Reconnects to the active session, if one exists. Primarily useful as a
     * troubleshooting tool.
     */
    async reconnectActiveSession() {
        // Get the foreground session from the Positron API
        const session = await positron.runtime.getForegroundSession();
        if (!session) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('No active session to reconnect to'),
            );
            return;
        }

        // Find the session in our list
        const kallichoreSession = this._sessions.find(
            (s) => s.metadata.sessionId === session.metadata.sessionId,
        );
        const dynState = await session.getDynState?.();
        const sessionName = dynState?.sessionName ?? session.metadata.sessionId;
        if (!kallichoreSession) {
            vscode.window.showInformationMessage(
                vscode.l10n.t(
                    'Active session {0} not managed by the kernel supervisor',
                    sessionName,
                ),
            );
            return;
        }

        // Ensure the session is still active
        if (kallichoreSession.runtimeState === positron.RuntimeState.Exited) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('Session {0} is not running', sessionName),
            );
            return;
        }

        // Disconnect the session; since the session is active, this should
        // trigger a reconnect.
        kallichoreSession.log('Disconnecting by user request', vscode.LogLevel.Info);
        kallichoreSession.disconnect();
    }

    /**
     * Restarts the supervisor, ending all sessions.
     */
    public async restartSupervisor(): Promise<void> {
        // If we never started the supervisor, just start it
        if (!this._started.isOpen()) {
            return this.ensureStarted();
        }

        await this.shutdownSupervisor(true);
        await this.ensureStarted();
    }

    /** Explicit management shutdown; a later session request may start a new server. */
    public async shutdownSupervisor(restarting = false): Promise<void> {
        const operation = this._stopping ?? this.stopSupervisor(restarting);
        this._stopping = operation;
        try {
            await operation;
        } finally {
            if (this._stopping === operation) {
                this._stopping = undefined;
            }
        }
    }

    private async stopSupervisor(restarting: boolean): Promise<void> {
        if (this._starting) {
            await this._starting.promise;
        }
        if (!this._started.isOpen()) {
            return;
        }

        // Keep the current connection intact if the shutdown request is rejected.
        // Exit notifications can arrive before the HTTP response; identify them as
        // intentional so RuntimeStartup does not restart kernels as crashed sessions.
        const restoreExitReasons = this._sessions
            .filter((session) => session.runtimeState !== positron.RuntimeState.Exited)
            .map((session) => session.prepareForSupervisorShutdown());
        try {
            await this._api.api.shutdownServer({ timeout: 5000 });
        } catch {
            if (!restarting) {
                restoreExitReasons.forEach((restore) => restore());
                throw new Error(
                    vscode.l10n.t(
                        'Failed to shut down the supervisor. Refresh to check its status.',
                    ),
                );
            }
            // Retain the existing recovery command's best-effort restart behavior.
            this.log(
                'Could not request server shutdown; continuing supervisor restart',
                vscode.LogLevel.Warning,
            );
        }
        this.log('Shutting down Kallichore server');
        this._processLease?.dispose();
        this._processLease = undefined;
        this._mcp.detach();
        const existingState = this._api.state;
        this._started = new Barrier();
        this._api = new KallichoreApiInstance(this._transport);
        this._logStreamer?.dispose();
        this._logStreamer = undefined;
        if (this._terminal) {
            const terminal = this._terminal;
            this._terminal = undefined;
            terminal.dispose();
        }

        // Clean up all the sessions and mark them as exited
        this._sessions.forEach((session) => {
            if (session.runtimeState !== positron.RuntimeState.Exited) {
                session.markExited(0, positron.RuntimeExitReason.Shutdown);
            }
            session.dispose();
        });
        this._sessions.length = 0;

        // Clear the workspace state so we don't try to reconnect to the old
        // server
        await this.saveServerState(undefined);

        // Do the same with the environment variable, and clean up the
        // connection file if it exists.
        const connectionFile = process.env['POSITRON_SUPERVISOR_CONNECTION_FILE'];
        delete process.env['POSITRON_SUPERVISOR_CONNECTION_FILE'];
        if (connectionFile && fs.existsSync(connectionFile)) {
            this.log(`Cleaning up connection file ${connectionFile}`);
            try {
                fs.unlinkSync(connectionFile);
            } catch (err) {
                // Not fatal; just log the error. We'll unset the environment
                // variable so we don't try to use this file again in any case.
                this.log(
                    `Failed to delete connection file ${connectionFile}: ${getErrorMessage(err)}`,
                );
            }
        }

        // Remove the existing server record
        if (existingState) {
            await KallichoreInstances.removeByPid(existingState.server_pid);
        }
    }

    /**
     * Log an output message to the output channel.
     *
     * This will format the message with a timestamp and the Positron prefix.
     * Since the output channel contains streaming logs from the supervisor,
     * this helps identify messages that are specifically from extension side.
     *
     * @param message
     */
    private log(message: string, level: vscode.LogLevel = vscode.LogLevel.Info) {
        this._log.appendLine(formatRawSupervisorLine(message, level));
    }

    private getWorkspaceName(): string | undefined {
        if (vscode.workspace.name) {
            return vscode.workspace.name;
        }
        const firstWorkspace = vscode.workspace.workspaceFolders?.[0];
        return firstWorkspace?.name;
    }
}

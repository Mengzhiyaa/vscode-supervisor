import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    type ILanguageRuntimeProvider,
    LanguageRuntimeStartupBehavior,
    type LanguageRuntimeMetadata,
    type RuntimeRootSignature,
} from '../../api';
import { RuntimeManager } from '../../runtime/manager';
import {
    RUNTIME_DISCOVERY_CACHE_STORAGE_KEY,
    RuntimeDiscoveryCache,
} from '../../runtime/runtimeDiscoveryCache';

class MemoryMemento implements vscode.Memento {
    readonly values = new Map<string, unknown>();
    keys(): readonly string[] {
        return [...this.values.keys()];
    }
    get<T>(key: string): T | undefined;
    get<T>(key: string, defaultValue: T): T;
    get<T>(key: string, defaultValue?: T): T | undefined {
        return (this.values.has(key) ? this.values.get(key) : defaultValue) as T | undefined;
    }
    update(key: string, value: unknown): Thenable<void> {
        this.values.set(key, value);
        return Promise.resolve();
    }
}

function logChannel(): vscode.LogOutputChannel {
    const noop = () => undefined;
    return {
        name: 'runtime-discovery-cache-test',
        logLevel: vscode.LogLevel.Trace,
        onDidChangeLogLevel: () => ({ dispose: noop }),
        trace: noop,
        debug: noop,
        info: noop,
        warn: noop,
        error: noop,
        append: noop,
        appendLine: noop,
        replace: noop,
        clear: noop,
        show: noop,
        hide: noop,
        dispose: noop,
    };
}

suite('[Unit] Runtime discovery cache', () => {
    test('publishes runtime provider registration after the provider is available', () => {
        const context = { globalState: new MemoryMemento() } as unknown as vscode.ExtensionContext;
        const manager = new RuntimeManager(context, {} as any, logChannel());
        const provider = { languageId: 'r' } as ILanguageRuntimeProvider<unknown>;
        const registrations: string[] = [];
        const listener = manager.onDidRegisterRuntimeProvider((languageId) => {
            registrations.push(languageId);
            assert.strictEqual(manager.getRuntimeProvider(languageId), provider);
        });

        const lease = manager.registerRuntimeProvider(provider);

        assert.deepStrictEqual(registrations, ['r']);
        lease.dispose();
        listener.dispose();
        manager.dispose();
    });

    test('uses the registered language channel for provider callbacks', async () => {
        const context = { globalState: new MemoryMemento() } as unknown as vscode.ExtensionContext;
        const frameworkLog = logChannel();
        const languageLog = logChannel();
        const seen: vscode.LogOutputChannel[] = [];
        const manager = new RuntimeManager(
            context,
            {
                registerDiscoveredRuntime: () => undefined,
            } as any,
            frameworkLog,
        );
        const provider = {
            languageId: 'r',
            languageName: 'R',
            discoverInstallations: async function* (log: vscode.LogOutputChannel) {
                seen.push(log);
                yield { path: '/usr/bin/R' };
            },
            createRuntimeMetadata: (
                _context: unknown,
                installation: unknown,
                log: vscode.LogOutputChannel,
            ) => {
                seen.push(log);
                return {
                    runtimeId: 'r-test',
                    runtimeName: 'R Test',
                    runtimePath: (installation as { path: string }).path,
                    languageId: 'r',
                } as LanguageRuntimeMetadata;
            },
            getRuntimePath: (installation: { path: string }) => installation.path,
        } as ILanguageRuntimeProvider<{ path: string }>;

        manager.registerRuntimeProvider(provider, undefined, languageLog);
        await manager.discoverLanguageRuntime('r', true);

        assert.deepStrictEqual(seen, [languageLog, languageLog]);
        manager.dispose();
    });

    test('does not let an older provider lease remove its replacement', () => {
        const context = { globalState: new MemoryMemento() } as unknown as vscode.ExtensionContext;
        const manager = new RuntimeManager(context, {} as any, logChannel());
        const provider = { languageId: 'r' } as ILanguageRuntimeProvider<unknown>;

        const older = manager.registerRuntimeProvider(provider);
        const newer = manager.registerRuntimeProvider(provider);
        older.dispose();
        assert.strictEqual(manager.getRuntimeProvider('r'), provider);

        newer.dispose();
        assert.strictEqual(manager.getRuntimeProvider('r'), undefined);
        manager.dispose();
    });

    test('ignores dynamic runtime removal events from an old provider generation', () => {
        const context = { globalState: new MemoryMemento() } as unknown as vscode.ExtensionContext;
        const removed: string[] = [];
        const manager = new RuntimeManager(
            context,
            {
                registerDiscoveredRuntime: () => undefined,
                unregisterDiscoveredRuntime: (runtimeId: string) => removed.push(runtimeId),
            } as any,
            logChannel(),
        );
        const oldDiscover = new vscode.EventEmitter<{ path: string }>();
        const oldRemove = new vscode.EventEmitter<{ runtimeId: string }>();
        const newDiscover = new vscode.EventEmitter<{ path: string }>();
        const newRemove = new vscode.EventEmitter<{ runtimeId: string }>();
        const makeProvider = (
            discover: vscode.Event<{ path: string }>,
            remove: vscode.Event<{ runtimeId: string }>,
        ) =>
            ({
                languageId: 'r',
                onDidDiscoverInstallation: discover,
                onDidRemoveRuntime: remove,
                getRuntimePath: (installation: { path: string }) => installation.path,
                createRuntimeMetadata: (_context: unknown, installation: { path: string }) => ({
                    runtimeId: installation.path,
                    runtimePath: installation.path,
                    languageId: 'r',
                }),
            }) as any;

        const oldLease = manager.registerRuntimeProvider(
            makeProvider(oldDiscover.event, oldRemove.event),
        );
        const newLease = manager.registerRuntimeProvider(
            makeProvider(newDiscover.event, newRemove.event),
        );
        newDiscover.fire({ path: 'runtime-1' });
        oldRemove.fire({ runtimeId: 'runtime-1' });
        assert.ok(manager.getRuntime('runtime-1'));

        newRemove.fire({ runtimeId: 'runtime-1' });
        assert.strictEqual(manager.getRuntime('runtime-1'), undefined);
        assert.deepStrictEqual(removed, ['runtime-1']);

        oldLease.dispose();
        newLease.dispose();
        oldDiscover.dispose();
        oldRemove.dispose();
        newDiscover.dispose();
        newRemove.dispose();
        manager.dispose();
    });

    test('invalidates legacy string root signatures within the current schema', async () => {
        const state = new MemoryMemento();
        await state.update(RUNTIME_DISCOVERY_CACHE_STORAGE_KEY, {
            schemaVersion: 2,
            buckets: {
                'test.extension::python': {
                    entries: [],
                    lastFullDiscovery: Date.now(),
                    discoveryRootSignature: 'legacy-roots',
                },
            },
        });

        const cache = new RuntimeDiscoveryCache(state, logChannel());

        assert.strictEqual(
            cache.getBucket('test.extension', 'python')?.discoveryRootSignature,
            undefined,
        );
    });

    test('requires an explicit cacheable opt-in from runtime metadata', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'supervisor-discovery-opt-in-'));
        const runtimePath = path.join(directory, 'runtime');
        await fs.writeFile(runtimePath, 'runtime');
        const cache = new RuntimeDiscoveryCache(new MemoryMemento(), logChannel());
        await cache.replaceBucket(
            'test.extension',
            'python',
            [
                {
                    runtimeId: 'project-runtime',
                    runtimeName: 'Project Runtime',
                    runtimePath,
                    runtimeVersion: '1',
                    runtimeShortName: '1',
                    runtimeSource: 'workspace',
                    languageId: 'python',
                    languageName: 'Python',
                    languageVersion: '3',
                    startupBehavior: LanguageRuntimeStartupBehavior.Explicit,
                },
            ],
            { entries: [] },
        );

        assert.deepStrictEqual(cache.getBucket('test.extension', 'python')?.entries, []);
        await fs.rm(directory, { recursive: true, force: true });
    });

    test('keeps long-lived runtimes and rescans a partially expired inventory', async () => {
        const state = new MemoryMemento();
        const paths = [process.execPath, __filename];
        const metadata = paths.map(
            (runtimePath) =>
                ({
                    runtimeId: runtimePath,
                    runtimePath,
                    languageId: 'r',
                    cacheable: true,
                }) as LanguageRuntimeMetadata,
        );
        const cache = new RuntimeDiscoveryCache(state, logChannel());
        await cache.replaceBucket('test.extension', 'r', metadata);

        const saved = state.get<{
            buckets: Record<string, { entries: { firstSeen: number; lastValidated: number }[] }>;
        }>(RUNTIME_DISCOVERY_CACHE_STORAGE_KEY)!;
        const entries = saved.buckets['test.extension::r'].entries;
        const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
        entries[0].firstSeen = old;
        const restored = new RuntimeDiscoveryCache(state, logChannel());
        assert.strictEqual(restored.getBucket('test.extension', 'r')?.entries.length, 2);

        entries[0].lastValidated = old;
        let scans = 0;
        const manager = new RuntimeManager(
            { globalState: state } as unknown as vscode.ExtensionContext,
            { registerDiscoveredRuntime: () => undefined } as any,
            logChannel(),
        );
        manager.registerRuntimeProvider<LanguageRuntimeMetadata>({
            extensionId: 'test.extension',
            languageId: 'r',
            languageName: 'R',
            discoverInstallations: async function* () {
                scans++;
                yield* metadata;
            },
            getRuntimePath: (runtime) => runtime.runtimePath,
            createRuntimeMetadata: (_context, runtime) => runtime,
            restoreInstallationFromMetadata: (runtime) => runtime,
            resolveInitialInstallation: async () => undefined,
            promptForInstallation: async () => undefined,
            formatRuntimeName: (runtime) => runtime.runtimePath,
            getRuntimeSource: () => 'test',
            createKernelSpec: async () => {
                throw new Error('Discovery must not start a kernel');
            },
        });

        try {
            await manager.discoverLanguageRuntime('r');
            assert.strictEqual(scans, 1);
            assert.deepStrictEqual(
                manager.runtimes.map((runtime) => runtime.runtimePath),
                paths,
            );
            const refreshed = new RuntimeDiscoveryCache(state, logChannel());
            assert.strictEqual(refreshed.getBucket('test.extension', 'r')?.entries.length, 2);
            await manager.discoverLanguageRuntime('r');
            assert.strictEqual(scans, 1);
        } finally {
            manager.dispose();
        }
    });

    test('restores an unchanged executable without rescanning the provider', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'supervisor-discovery-'));
        const runtimePath = path.join(directory, 'runtime');
        await fs.writeFile(runtimePath, 'runtime');
        const state = new MemoryMemento();
        const context = {
            globalState: state,
        } as unknown as vscode.ExtensionContext;
        const sessionManager = {
            registerDiscoveredRuntime: () => true,
        } as any;
        let discoveryCalls = 0;
        let discoveryRootSignature: RuntimeRootSignature = {
            entries: [{ path: '/roots/a', exists: true, mtimeMs: 1 }],
            opaque: 'settings-a',
        };
        const metadata: LanguageRuntimeMetadata = {
            runtimeId: 'cached-runtime',
            runtimeName: 'Cached Runtime',
            runtimePath,
            runtimeVersion: '1',
            runtimeShortName: '1',
            runtimeSource: 'test',
            languageId: 'cache-language',
            languageName: 'Cache',
            languageVersion: '1',
            startupBehavior: LanguageRuntimeStartupBehavior.Explicit,
            cacheable: true,
        };
        const provider: ILanguageRuntimeProvider<{ path: string }> = {
            extensionId: 'runtime-discovery-cache-test',
            languageId: 'cache-language',
            languageName: 'Cache',
            getDiscoveryRootSignature: async () => discoveryRootSignature,
            discoverInstallations: async function* () {
                discoveryCalls++;
                yield { path: runtimePath };
            },
            resolveInitialInstallation: async () => undefined,
            promptForInstallation: async () => undefined,
            formatRuntimeName: () => 'Cached Runtime',
            getRuntimePath: (installation) => installation.path,
            getRuntimeSource: () => 'test',
            createRuntimeMetadata: () => metadata,
            createKernelSpec: async () => ({
                argv: [],
                env: {},
                display_name: 'Cache',
                language: 'cache-language',
                kernel_protocol_version: '5.3',
            }),
            restoreInstallationFromMetadata: (value) => ({ path: value.runtimePath }),
        };

        const first = new RuntimeManager(context, sessionManager, logChannel());
        first.registerRuntimeProvider(provider);
        await first.discoverAllRuntimes([]);
        assert.strictEqual(discoveryCalls, 1);
        first.dispose();

        const second = new RuntimeManager(context, sessionManager, logChannel());
        second.registerRuntimeProvider(provider);
        await second.discoverAllRuntimes([]);
        assert.strictEqual(discoveryCalls, 1);
        assert.strictEqual(second.runtimes[0]?.runtimeId, metadata.runtimeId);
        second.dispose();

        discoveryRootSignature = {
            entries: [{ path: '/roots/a', exists: true, mtimeMs: 2 }],
            opaque: 'settings-a',
        };
        const third = new RuntimeManager(context, sessionManager, logChannel());
        third.registerRuntimeProvider(provider);
        await third.discoverAllRuntimes([]);
        assert.strictEqual(
            discoveryCalls,
            2,
            'a changed discovery root must bypass an otherwise valid cache bucket',
        );
        third.dispose();
        await fs.rm(directory, { recursive: true, force: true });
    });

    test('prefers a freshly resolved workspace installation over a cached global installation', async () => {
        const context = { globalState: new MemoryMemento() } as unknown as vscode.ExtensionContext;
        const registered: LanguageRuntimeMetadata[] = [];
        const manager = new RuntimeManager(
            context,
            {
                registerDiscoveredRuntime: (
                    _languageId: string,
                    _installation: unknown,
                    metadata: LanguageRuntimeMetadata,
                ) => {
                    registered.push(metadata);
                },
                unregisterDiscoveredRuntime: () => {},
            } as any,
            logChannel(),
        );
        const globalInstallation = { path: '/usr/bin/python' };
        const workspaceInstallation = { path: '/workspace/.venv/bin/python' };
        const provider: ILanguageRuntimeProvider<{ path: string }> = {
            languageId: 'python',
            languageName: 'Python',
            discoverInstallations: async function* () {
                return;
            },
            resolveInitialInstallation: async () => workspaceInstallation,
            promptForInstallation: async () => undefined,
            formatRuntimeName: (installation) => installation.path,
            getRuntimePath: (installation) => installation.path,
            getRuntimeSource: () => 'test',
            createRuntimeMetadata: (_extensionContext, installation) => ({
                runtimeId: installation.path,
                runtimeName: installation.path,
                runtimePath: installation.path,
                runtimeVersion: '1',
                runtimeShortName: '1',
                runtimeSource: 'test',
                languageId: 'python',
                languageName: 'Python',
                languageVersion: '3',
                startupBehavior: LanguageRuntimeStartupBehavior.Explicit,
            }),
            createKernelSpec: async () => ({
                argv: [],
                display_name: 'Python',
                language: 'python',
                kernel_protocol_version: '5.3',
            }),
            shouldRecommendForWorkspace: async () => true,
        };
        manager.registerRuntimeProvider(provider);
        manager.registerDiscoveredRuntime(
            'python',
            globalInstallation,
            provider.createRuntimeMetadata(context, globalInstallation, logChannel()),
        );

        const recommendations = await manager.recommendWorkspaceRuntimes([]);

        assert.strictEqual(recommendations[0]?.runtimePath, workspaceInstallation.path);
        assert.strictEqual(registered.at(-1)?.runtimePath, workspaceInstallation.path);
        assert.strictEqual(
            recommendations[0].startupBehavior,
            LanguageRuntimeStartupBehavior.Explicit,
        );

        manager.registerRuntimeProvider({
            ...provider,
            workspaceRecommendationBehavior: LanguageRuntimeStartupBehavior.Immediate,
        });
        const [recommendation] = await manager.recommendWorkspaceRuntimes([]);
        assert.strictEqual(
            recommendation.startupBehavior,
            LanguageRuntimeStartupBehavior.Immediate,
        );
        assert.strictEqual(recommendation.cacheable, false);
        assert.strictEqual(
            registered.at(-1)?.startupBehavior,
            LanguageRuntimeStartupBehavior.Explicit,
        );
        assert.strictEqual(
            manager.getRuntime(recommendation.runtimeId)?.startupBehavior,
            LanguageRuntimeStartupBehavior.Explicit,
        );
        manager.dispose();
    });
});

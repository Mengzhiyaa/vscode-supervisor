import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    canExecuteTargetPlatform,
    extractWindowsZip,
    normalizePlatform,
} from './install-binaries.mjs';

test('normalizes workflow and Node platform aliases', () => {
    assert.equal(normalizePlatform('macos-aarch64'), 'darwin-arm64');
    assert.equal(normalizePlatform('win32-amd64'), 'windows-x64');
    assert.equal(normalizePlatform('linux-x86_64'), 'linux-x64');
});

test('runs the version probe only for executable host targets', () => {
    assert.equal(canExecuteTargetPlatform('linux-x64', 'linux-x64'), true);
    assert.equal(canExecuteTargetPlatform('linux-arm64', 'linux-x64'), false);
    assert.equal(canExecuteTargetPlatform('windows-x64', 'linux-x64'), false);
    assert.equal(canExecuteTargetPlatform('darwin-universal', 'darwin-arm64'), true);
    assert.equal(canExecuteTargetPlatform('darwin-universal', 'darwin-x64'), true);
});

test('omits the inherited module path only from the Windows PowerShell child', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-supervisor-extraction-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    t.mock.method(console, 'log', () => {});

    const modulePathName = 'PsModulePath';
    const previousModulePath = process.env[modulePathName];
    const inheritedModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
    process.env[modulePathName] = inheritedModulePath;
    t.after(() => {
        if (previousModulePath === undefined) {
            delete process.env[modulePathName];
        } else {
            process.env[modulePathName] = previousModulePath;
        }
    });

    extractWindowsZip('kallichore.zip', directory, (_command, _args, { env }) => {
        assert.equal(Object.keys(env).some((name) => name.toUpperCase() === 'PSMODULEPATH'), false);
    });
    assert.equal(process.env[modulePathName], inheritedModulePath);
});

test('streams Windows extraction diagnostics and lists partial output on failure', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-supervisor-extraction-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const log = t.mock.method(console, 'log', () => {});
    const extractionError = new Error('PowerShell exited with code 1');

    assert.throws(() => {
        extractWindowsZip("C:\\cache\\release's.zip", directory, (command, args, options) => {
            assert.equal(command, 'powershell.exe');
            assert.match(args.at(-1), /-LiteralPath 'C:\\cache\\release''s\.zip'/);
            assert.match(args.at(-1), /-Verbose -ErrorAction Stop/);
            assert.deepEqual(options.stdio, ['ignore', 'inherit', 'inherit']);
            fs.mkdirSync(path.join(directory, 'nested'));
            fs.writeFileSync(path.join(directory, 'nested', 'LICENSE.txt'), 'license');
            throw extractionError;
        });
    }, (error) => error === extractionError);

    assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
        [`Extracted entries in ${directory}\n  nested\n  ${path.join('nested', 'LICENSE.txt')}`],
    ]);
});

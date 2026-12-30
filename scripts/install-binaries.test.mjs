import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { extractZipBinary, extractZipLicense } from './extract-zip-binary.cjs';
import { canExecuteTargetPlatform, normalizePlatform } from './install-binaries.mjs';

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

test('extracts only the requested executable from a nested ZIP entry', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor's binary-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archive = path.join(dir, 'kallichore.zip');
    const staged = path.join(dir, '.install-kcserver.exe');
    const bytes = Buffer.from([0x4d, 0x5a, 0x00, 0xff]);
    const zip = new JSZip();
    zip.file('LICENSE', 'license');
    zip.file('bin/kcserver.exe', bytes);
    fs.writeFileSync(
        archive,
        await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    );

    await extractZipBinary(archive, 'kcserver.exe', staged);
    assert.deepEqual(fs.readFileSync(staged), bytes);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.install-kcserver.exe', 'kallichore.zip']);
});

test('rejects a ZIP missing the requested executable before writing a staged file', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-zip-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archive = path.join(dir, 'kallichore.zip');
    const staged = path.join(dir, '.install-kcserver');
    const zip = new JSZip();
    zip.file('kcserver.exe', 'wrong target');
    fs.writeFileSync(archive, await zip.generateAsync({ type: 'nodebuffer' }));

    await assert.rejects(
        extractZipBinary(archive, 'kcserver', staged),
        /kcserver in kallichore.zip/,
    );
    assert.equal(fs.existsSync(staged), false);
});

test('extracts the license file shipped in the archive', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-zip-license-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archive = path.join(dir, 'kallichore.zip');
    const staged = path.join(dir, '.install-kcserver');
    const stagedLicense = path.join(dir, '.install-LICENSE');
    const zip = new JSZip();
    zip.file('kcserver', 'binary');
    zip.file('LICENSE', 'Apache-2.0 text');
    fs.writeFileSync(
        archive,
        await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    );

    assert.equal(await extractZipLicense(archive, stagedLicense), 'LICENSE');
    assert.equal(fs.readFileSync(stagedLicense, 'utf8'), 'Apache-2.0 text');
    assert.equal(fs.existsSync(staged), false);
});

test('matches nested and suffixed license names, returns null when absent', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-zip-license-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archive = path.join(dir, 'kallichore.zip');
    const stagedLicense = path.join(dir, '.install-LICENSE');
    const zip = new JSZip();
    zip.file('bin/kcserver', 'binary');
    zip.file('docs/License.txt', 'license text');
    fs.writeFileSync(archive, await zip.generateAsync({ type: 'nodebuffer' }));
    assert.equal(await extractZipLicense(archive, stagedLicense), 'License.txt');

    const bare = path.join(dir, 'bare.zip');
    const zip2 = new JSZip();
    zip2.file('kcserver', 'binary');
    fs.writeFileSync(bare, await zip2.generateAsync({ type: 'nodebuffer' }));
    assert.equal(await extractZipLicense(bare, stagedLicense), null);
});

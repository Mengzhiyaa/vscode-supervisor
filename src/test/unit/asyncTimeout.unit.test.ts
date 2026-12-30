import * as assert from 'assert';
import { isTimeoutError, withTimeout } from '../../supervisor/async';

suite('[Unit] withTimeout', () => {
    test('resolves with the underlying value before the deadline', async () => {
        assert.strictEqual(await withTimeout(Promise.resolve(42), 1000, 'unused'), 42);
    });

    test('rejects with a TimeoutError (not a plain Error) after the deadline', async () => {
        await assert.rejects(
            withTimeout(new Promise<never>(() => undefined), 10, 'too slow'),
            (error: unknown) => {
                assert.ok(isTimeoutError(error));
                assert.strictEqual(error.message, 'too slow');
                assert.strictEqual(error.timeoutMs, 10);
                return true;
            },
        );
    });

    test('propagates underlying rejections unchanged', async () => {
        const failure = new Error('boom');
        await assert.rejects(
            withTimeout(Promise.reject(failure), 1000, 'unused'),
            (error: unknown) => {
                assert.strictEqual(error, failure);
                assert.strictEqual(isTimeoutError(error), false);
                return true;
            },
        );
    });
});

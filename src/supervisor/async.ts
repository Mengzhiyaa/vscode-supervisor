/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2024 Posit Software, PBC. All rights reserved.
 *  Licensed under the Elastic License 2.0. See LICENSE.txt for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * PromiseHandles is a class that represents a promise that can be resolved or
 * rejected externally.
 */
export class PromiseHandles<T> {
    resolve!: (value: T | Promise<T>) => void;

    reject!: (error: unknown) => void;

    promise: Promise<T>;

    constructor() {
        this.promise = new Promise((resolve, reject) => {
            this.resolve = resolve;
            this.reject = reject;
        });
    }
}

/**
 * A barrier that is initially closed and then becomes opened permanently.
 * Ported from VS Code's async.ts.
 */

export class Barrier {
    private _isOpen: boolean;
    private _isCancelled = false;
    private _promise: Promise<boolean>;
    private _completePromise!: (v: boolean) => void;
    private _errorPromise!: (err: Error) => void;

    constructor() {
        this._isOpen = false;
        this._promise = new Promise<boolean>((c, e) => {
            this._completePromise = c;
            this._errorPromise = e;
        });
        this._promise.catch(() => undefined);
    }

    isOpen(): boolean {
        return this._isOpen;
    }

    isCancelled(): boolean {
        return this._isCancelled;
    }

    open(): void {
        if (this._isCancelled) {
            return;
        }
        this._isOpen = true;
        this._completePromise(true);
    }

    cancel(error: Error): void {
        this._isOpen = false;
        this._isCancelled = true;
        this._errorPromise(error);
        this._promise = Promise.reject(error);
        this._promise.catch(() => undefined);
    }

    wait(): Promise<boolean> {
        return this._promise;
    }
}

/**
 * Wraps a promise in a timeout that rejects the promise if it does not resolve
 * within the given time.
 *
 * @param promise The promise to wrap
 * @param timeout The timeout interval in milliseconds
 * @param message The error message to use if the promise times out
 *
 * @returns The wrapped promise
 */
export class TimeoutError extends Error {
    readonly code = 'ERR_TIMEOUT' as const;
    readonly timeoutMs: number;
    constructor(message: string, timeoutMs: number) {
        super(message);
        this.name = 'TimeoutError';
        this.timeoutMs = timeoutMs;
    }
}

export function isTimeoutError(error: unknown): error is TimeoutError {
    return error instanceof TimeoutError;
}

export function withTimeout<T>(promise: Promise<T>, timeout: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(message, timeout)), timeout);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    });
}

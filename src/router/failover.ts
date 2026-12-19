import type { BaseProvider } from '../providers/base.js';
import {
  categorizeProviderError,
  createAbortProviderError,
  createTimeoutProviderError,
  NexusProviderError,
  type NexusProviderErrorCategory,
} from '../providers/errors.js';
import type { RetryConfig } from '../types/config.js';
import type { ProviderCallContext } from '../types/lifecycle.js';
import type { CompletionRequest } from '../types/messages.js';
import type { NexusResponse, NexusStream, ResponseAttempt, StreamChunk } from '../types/response.js';
import { generateRequestId } from '../utils/ids.js';
import type { RouteAttempt, RouteDecision } from './types.js';

const ABORT_SETTLE_GRACE_MS = 100;

interface AttemptContext {
  signal: AbortSignal;
  deadline?: number;
  cancellationError(): NexusProviderError | undefined;
  cleanup(): void;
}

interface LinkedAbortController {
  controller: AbortController;
  cleanup(): void;
}

class UnsettledProviderAttemptError extends NexusProviderError {}

export interface ExecutionOptions {
  timeoutMs?: number;
  retry?: RetryConfig;
  onAttemptSuccess?: (providerName: string, latencyMs: number) => void;
  onAttemptFailure?: (providerName: string, error: unknown) => void;
  /**
   * Asked before every attempt, retries included. Returning false skips the provider and moves to
   * the next fallback — how an open circuit, or a half-open one whose probe slots are taken, keeps
   * a request away from a provider the router chose before the circuit changed.
   */
  allowAttempt?: (providerName: string) => boolean;
  /**
   * What every attempt hands its provider besides the request: the operation's id, its trace
   * headers, and its idempotency key. Each attempt adds its own signal and deadline.
   */
  callContext?: Omit<ProviderCallContext, 'signal' | 'deadline'>;
  /**
   * Resolves a provider's credential again after the provider refused it. Resolving to true makes
   * the attempt once more, without counting it as a retry: how a rotated key reaches a call already
   * under way.
   */
  refreshCredential?: (providerName: string) => Promise<boolean>;
  /**
   * Optional per-attempt preparation run immediately before invoking each provider (primary and
   * fallbacks): negotiates capabilities, checks per-provider rate limits, and verifies budgets for
   * the concrete attempt model. Returning `{ skip: true, reason }` skips this attempt and continues
   * to the next fallback.
   */
  prepareAttempt?: (
    attempt: RouteAttempt,
    request: CompletionRequest,
  ) =>
    | Promise<CompletionRequest | { skip: true; reason: string; error?: unknown }>
    | CompletionRequest
    | { skip: true; reason: string; error?: unknown };
  /**
   * Optional per-attempt post-validation hook (for example response-format checking with repair
   * retries). Throwing an error marked `retryable: true` triggers failover to the next attempt.
   */
  validateResponse?: (
    response: NexusResponse,
    attempt: RouteAttempt,
    request: CompletionRequest,
    provider: BaseProvider,
    callContext: ProviderCallContext,
  ) => Promise<NexusResponse>;
  /** Removes resolved credentials from an attempt's error before anything records it. */
  scrub?: <E>(error: E) => E;
}

/**
 * Runs a routing decision: the primary provider, then each fallback, honouring per-attempt
 * timeouts, rate limits, and circuits.
 */
export class FailoverExecutor {
  /**
   * Completes through the first attempt that succeeds. Throws with every attempt's error when none
   * does.
   */
  async complete(
    request: CompletionRequest,
    decision: RouteDecision,
    providers: Map<string, BaseProvider>,
    options: ExecutionOptions = {},
  ): Promise<NexusResponse> {
    const attempts = attemptsOf(decision);
    const errors: string[] = [];
    const failures: ResponseAttempt[] = [];
    const retry = this.mergeRetry(options.retry, request.retry);
    const timeoutMs = this.resolveTimeout(request.timeoutMs, options.timeoutMs);
    const refreshed = new Set<string>();

    attemptsLoop: for (const attempt of attempts) {
      const provider = providers.get(attempt.providerName);
      if (!provider) continue;
      let lastError: unknown;

      for (let retryIndex = 0; retryIndex <= maxRetriesFor(attempt, retry); retryIndex += 1) {
        if (options.allowAttempt && !options.allowAttempt(attempt.providerName)) {
          errors.push(`${attempt.providerName}/${attempt.model}: circuit open`);
          break;
        }
        let attemptRequest: CompletionRequest = { ...request, model: attempt.model };
        if (options.prepareAttempt) {
          const prepared = await options.prepareAttempt(attempt, attemptRequest);
          if ('skip' in prepared && prepared.skip) {
            errors.push(`${attempt.providerName}/${attempt.model}: ${prepared.reason}`);
            if (prepared.error) {
              failures.push(failureOf(attempt, prepared.error));
            }
            if (attempts.length === 1 && prepared.error instanceof Error) {
              throw prepared.error;
            }
            break;
          }
          attemptRequest = prepared as CompletionRequest;
        }
        let context: AttemptContext | undefined;
        try {
          this.throwIfAborted(request.signal, attempt.providerName, attempt.model);
          context = this.createAttemptContext(
            request.signal,
            attempt.timeoutMs ?? timeoutMs,
            attempt.providerName,
            attempt.model,
          );
          const started = Date.now();
          const callCtx = callContextOf(options, context, attempt.providerName);
          const providerPromise = Promise.resolve(
            provider.complete({ ...attemptRequest, signal: context.signal }, callCtx),
          );
          let response = await this.waitForCompletion(providerPromise, context, attempt.providerName, attempt.model);
          if (options.validateResponse) {
            response = await options.validateResponse(response, attempt, attemptRequest, provider, callCtx);
          }
          options.onAttemptSuccess?.(attempt.providerName, Date.now() - started);
          response.meta.routingDecision = {
            reason: decision.reason,
            fallbacksConsidered: attempts.length - 1,
            provider: attempt.providerName,
            model: attempt.model,
          };
          if (retryIndex > 0) {
            response.meta.guardrailsApplied.push(`provider-retry-${retryIndex}`);
          }
          if (failures.length) response.meta.failedAttempts = failures;
          return response;
        } catch (caught) {
          const raw = caught instanceof NexusProviderError ? caught : (context?.cancellationError() ?? caught);
          const error = options.scrub ? options.scrub(raw) : raw;
          lastError = error;
          // A refused credential is resolved again, and the attempt made once more on it.
          if (await this.refreshAfterRefusal(error, attempt.providerName, refreshed, options)) {
            retryIndex -= 1;
            continue;
          }
          // Non-retryable validation errors should surface directly rather than hiding behind a failover aggregate.
          if (
            error instanceof Error &&
            error.name === 'ResponseFormatError' &&
            !(error as { retryable?: boolean }).retryable
          ) {
            throw error;
          }
          options.onAttemptFailure?.(attempt.providerName, error);
          if (error instanceof NexusProviderError && error.category === 'abort') {
            throw error;
          }
          const message = `${attempt.providerName}/${attempt.model}: ${error instanceof Error ? error.message : String(error)}`;
          errors.push(message);
          failures.push(failureOf(attempt, error));

          if (error instanceof UnsettledProviderAttemptError) {
            break attemptsLoop;
          }
          if (!this.shouldRetry(error, retry, retryIndex, attempt)) {
            break;
          }
        } finally {
          context?.cleanup();
        }

        await this.delay(this.retryDelay(retry, retryIndex, lastError, attempt), request.signal);
      }
    }

    throw new Error(`All routing attempts failed: ${errors.join(' | ')}`);
  }

  /** Streams through the first attempt that starts successfully. */
  stream(
    request: CompletionRequest,
    decision: RouteDecision,
    providers: Map<string, BaseProvider>,
    options: ExecutionOptions = {},
  ): NexusStream {
    const self = this;
    const linked = this.createLinkedAbortController(request.signal);
    const abortLinked = (reason?: unknown) => {
      if (!linked.controller.signal.aborted) linked.controller.abort(reason);
      linked.cleanup();
    };
    return {
      [Symbol.asyncIterator]() {
        const iterator = (async function* () {
          const attempts = attemptsOf(decision);
          try {
            yield* self.streamAttempts({ ...request, signal: linked.controller.signal }, attempts, providers, options);
          } finally {
            linked.cleanup();
          }
        })();
        return {
          next: () => iterator.next(),
          return: () => {
            abortLinked('stream consumer stopped');
            return iterator.return();
          },
          throw: (error?: unknown) => {
            abortLinked(error);
            return iterator.throw(error);
          },
        };
      },
      abort() {
        abortLinked();
      },
    };
  }

  private async *streamAttempts(
    request: CompletionRequest,
    attempts: RouteAttempt[],
    providers: Map<string, BaseProvider>,
    options: ExecutionOptions,
  ): AsyncGenerator<StreamChunk> {
    const retry = this.mergeRetry(options.retry, request.retry);
    const timeoutMs = this.resolveTimeout(request.timeoutMs, options.timeoutMs);
    const errors: string[] = [];
    const failures: ResponseAttempt[] = [];

    const refreshed = new Set<string>();
    attemptsLoop: for (const attempt of attempts) {
      const provider = providers.get(attempt.providerName);
      if (!provider) continue;

      for (let retryIndex = 0; retryIndex <= maxRetriesFor(attempt, retry); retryIndex += 1) {
        if (options.allowAttempt && !options.allowAttempt(attempt.providerName)) {
          errors.push(`${attempt.providerName}/${attempt.model}: circuit open`);
          break;
        }
        let attemptRequest: CompletionRequest = { ...request, model: attempt.model };
        if (options.prepareAttempt) {
          const prepared = await options.prepareAttempt(attempt, attemptRequest);
          if ('skip' in prepared && prepared.skip) {
            errors.push(`${attempt.providerName}/${attempt.model}: ${prepared.reason}`);
            if (prepared.error) failures.push(failureOf(attempt, prepared.error));
            break;
          }
          attemptRequest = prepared as CompletionRequest;
        }
        const started = Date.now();
        let emitted = false;
        let completed = false;
        let stopped = false;
        let context: AttemptContext | undefined;
        let providerStream: NexusStream | undefined;
        let iterator: AsyncIterator<StreamChunk> | undefined;
        let pendingNext: Promise<IteratorResult<StreamChunk>> | undefined;
        let abortProviderStream: (() => void) | undefined;
        let attemptError: unknown;

        try {
          this.throwIfAborted(request.signal, attempt.providerName, attempt.model);
          context = this.createAttemptContext(
            request.signal,
            attempt.timeoutMs ?? timeoutMs,
            attempt.providerName,
            attempt.model,
          );
          providerStream = provider.stream(
            { ...attemptRequest, signal: context.signal },
            callContextOf(options, context, attempt.providerName),
          );
          abortProviderStream = () => this.abortProviderStream(providerStream);
          context.signal.addEventListener('abort', abortProviderStream, { once: true });
          iterator = providerStream[Symbol.asyncIterator]();

          while (true) {
            const cancellation = context.cancellationError();
            if (cancellation) throw cancellation;

            pendingNext = Promise.resolve(iterator.next());
            const result = await this.waitForAttempt(pendingNext, context);
            pendingNext = undefined;
            if (result.done) {
              completed = true;
              options.onAttemptSuccess?.(attempt.providerName, Date.now() - started);
              return;
            }

            const chunk = result.value;
            if (chunk.type === 'error') throw new Error(chunk.error || 'stream error');
            emitted = emitted || chunk.type === 'text' || chunk.type === 'tool_call';
            // The stream's last chunk carries what failed before it, as a response's meta does.
            yield chunk.type === 'done' && failures.length
              ? { ...chunk, meta: { ...chunk.meta, failedAttempts: [...failures] } }
              : chunk;
          }
        } catch (caught) {
          const cancellation = context?.cancellationError();
          attemptError = caught instanceof NexusProviderError ? caught : (cancellation ?? caught);
          const settled = await this.stopProviderStream(providerStream, iterator, pendingNext);
          stopped = true;
          if (!settled) {
            attemptError = this.createUnsettledAttemptError(attemptError, attempt.providerName, attempt.model);
          }
        } finally {
          if (!completed && !stopped) {
            await this.stopProviderStream(providerStream, iterator, pendingNext);
          }
          if (context && abortProviderStream) {
            context.signal.removeEventListener('abort', abortProviderStream);
          }
          context?.cleanup();
        }

        if (attemptError === undefined) return;
        attemptError = options.scrub?.(attemptError) ?? attemptError;
        // Nothing was sent to the caller yet when a provider refuses a credential up front.
        if (!emitted && (await this.refreshAfterRefusal(attemptError, attempt.providerName, refreshed, options))) {
          retryIndex -= 1;
          continue;
        }
        options.onAttemptFailure?.(attempt.providerName, attemptError);

        if (attemptError instanceof NexusProviderError && attemptError.category === 'abort') {
          return;
        }

        errors.push(
          `${attempt.providerName}/${attempt.model}: ${attemptError instanceof Error ? attemptError.message : String(attemptError)}`,
        );
        failures.push(failureOf(attempt, attemptError));

        if (attemptError instanceof UnsettledProviderAttemptError) break attemptsLoop;
        if (emitted) break attemptsLoop;
        if (!this.shouldRetry(attemptError, retry, retryIndex, attempt)) break;

        try {
          await this.delay(this.retryDelay(retry, retryIndex, attemptError, attempt), request.signal);
        } catch (error) {
          if (error instanceof NexusProviderError && error.category === 'abort') return;
          throw error;
        }
      }
    }

    yield { type: 'error', error: `All streaming attempts failed: ${errors.join(' | ')}` };
  }

  /**
   * Whether an attempt is worth making once more because the provider refused its credential and a
   * fresh one was resolved: once per provider per operation, and only with a resolver.
   */
  private async refreshAfterRefusal(
    error: unknown,
    providerName: string,
    refreshed: Set<string>,
    options: ExecutionOptions,
  ): Promise<boolean> {
    if (!options.refreshCredential || refreshed.has(providerName)) return false;
    if (!(error instanceof NexusProviderError) || error.category !== 'auth') return false;
    refreshed.add(providerName);
    return options.refreshCredential(providerName);
  }

  private async waitForCompletion<T>(
    providerPromise: Promise<T>,
    context: AttemptContext,
    providerName: string,
    model: string,
  ): Promise<T> {
    try {
      return await this.waitForAttempt(providerPromise, context);
    } catch (error) {
      const cancellation = context.cancellationError();
      if (!cancellation) throw error;

      if (cancellation.category === 'timeout') {
        const settled = await this.waitForSettlement(providerPromise);
        if (!settled) {
          throw this.createUnsettledAttemptError(cancellation, providerName, model);
        }
      }

      throw cancellation;
    }
  }

  private waitForAttempt<T>(promise: Promise<T>, context: AttemptContext): Promise<T> {
    const existingCancellation = context.cancellationError();
    if (existingCancellation) return Promise.reject(existingCancellation);

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        context.signal.removeEventListener('abort', onAbort);
        callback();
      };
      const onAbort = () => {
        finish(() =>
          reject(context.cancellationError() ?? createAbortProviderError('router', 'attempt', context.signal.reason)),
        );
      };

      context.signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(context.cancellationError() ?? error)),
      );
    });
  }

  private createAttemptContext(
    parentSignal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    providerName: string,
    model: string,
  ): AttemptContext {
    const controller = new AbortController();
    let cancellation: NexusProviderError | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    const cancel = (error: NexusProviderError) => {
      if (controller.signal.aborted) return;
      cancellation = error;
      controller.abort(error);
    };
    const cancelFromParent = () => {
      cancel(createAbortProviderError(providerName, model, parentSignal?.reason));
    };

    if (parentSignal?.aborted) {
      cancelFromParent();
    } else {
      parentSignal?.addEventListener('abort', cancelFromParent, { once: true });
      if (timeoutMs !== undefined) {
        timeout = setTimeout(() => {
          cancel(createTimeoutProviderError(providerName, model, timeoutMs));
        }, timeoutMs);
      }
    }

    return {
      signal: controller.signal,
      ...(timeoutMs !== undefined ? { deadline: Date.now() + timeoutMs } : {}),
      cancellationError: () => cancellation,
      cleanup: () => {
        if (timeout) clearTimeout(timeout);
        parentSignal?.removeEventListener('abort', cancelFromParent);
      },
    };
  }

  private async stopProviderStream(
    stream: NexusStream | undefined,
    iterator: AsyncIterator<StreamChunk> | undefined,
    pendingNext: Promise<IteratorResult<StreamChunk>> | undefined,
  ): Promise<boolean> {
    this.abortProviderStream(stream);

    if (pendingNext && !(await this.waitForSettlement(pendingNext))) {
      return false;
    }

    if (!iterator?.return) return true;
    let closePromise: Promise<IteratorResult<StreamChunk>>;
    try {
      closePromise = Promise.resolve(iterator.return());
    } catch {
      return true;
    }
    return this.waitForSettlement(closePromise);
  }

  private abortProviderStream(stream: NexusStream | undefined): void {
    try {
      stream?.abort();
    } catch {
      // Cancellation is best effort; the linked AbortSignal remains authoritative.
    }
  }

  private waitForSettlement(promise: Promise<unknown>): Promise<boolean> {
    return new Promise((resolve) => {
      let finished = false;
      const finish = (settled: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        resolve(settled);
      };
      const timeout = setTimeout(() => finish(false), ABORT_SETTLE_GRACE_MS);
      promise.then(
        () => finish(true),
        () => finish(true),
      );
    });
  }

  private createUnsettledAttemptError(
    error: unknown,
    providerName: string,
    model: string,
  ): UnsettledProviderAttemptError {
    const category = this.categorizeError(error);
    const message = error instanceof Error ? error.message : String(error);
    return new UnsettledProviderAttemptError({
      provider: providerName,
      model,
      category,
      retryable: false,
      message: `${message}; provider attempt did not settle after it was stopped`,
      cause: error,
    });
  }

  private resolveTimeout(
    requestTimeoutMs: number | undefined,
    globalTimeoutMs: number | undefined,
  ): number | undefined {
    const timeoutMs = requestTimeoutMs ?? globalTimeoutMs;
    return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined;
  }

  private mergeRetry(global?: RetryConfig, request?: CompletionRequest['retry']): Required<RetryConfig> {
    return {
      enabled: request?.enabled ?? global?.enabled ?? false,
      maxRetries: request?.maxRetries ?? global?.maxRetries ?? 1,
      baseDelayMs: request?.baseDelayMs ?? global?.baseDelayMs ?? 250,
      maxDelayMs: request?.maxDelayMs ?? global?.maxDelayMs ?? 2000,
      backoff: request?.backoff ?? global?.backoff ?? 'exponential',
      jitter: request?.jitter ?? global?.jitter ?? false,
      retryOn: global?.retryOn || ['timeout', 'rate-limit', 'server-error', 'network'],
    };
  }

  private shouldRetry(
    error: unknown,
    retry: Required<RetryConfig>,
    retryIndex: number,
    attempt?: RouteAttempt,
  ): boolean {
    // A rate-limit policy on the attempt was asked for explicitly, so it applies even with retries off.
    if (attempt?.rateLimit && this.categorizeError(error) === 'rate-limit') {
      return retryIndex < attempt.rateLimit.maxRetries;
    }
    if (!retry.enabled || retryIndex >= retry.maxRetries) return false;
    if (error instanceof NexusProviderError && !error.retryable) return false;
    const category = this.categorizeError(error);
    return retry.retryOn.includes(category as Required<RetryConfig>['retryOn'][number]);
  }

  private categorizeError(error: unknown): NexusProviderErrorCategory {
    if (error instanceof NexusProviderError) return error.category;
    return categorizeProviderError(error);
  }

  private retryDelay(
    retry: Required<RetryConfig>,
    retryIndex: number,
    error?: unknown,
    attempt?: RouteAttempt,
  ): number {
    if (error instanceof NexusProviderError && error.retryAfterMs !== undefined) {
      return Math.min(
        error.retryAfterMs,
        Math.max(retry.maxDelayMs, attempt?.rateLimit?.retryAfterMs ?? retry.maxDelayMs),
      );
    }
    if (attempt?.rateLimit && error !== undefined && this.categorizeError(error) === 'rate-limit') {
      return attempt.rateLimit.retryAfterMs;
    }
    const multiplier = retry.backoff === 'exponential' ? 2 ** retryIndex : 1;
    const base = Math.min(retry.baseDelayMs * multiplier, retry.maxDelayMs);
    if (!retry.jitter) return base;
    return Math.round(base * (0.5 + Math.random() * 0.5));
  }

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(createAbortProviderError('router', 'retry-delay', signal.reason));
    if (ms <= 0) return Promise.resolve();

    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const timeout = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timeout);
        cleanup();
        reject(createAbortProviderError('router', 'retry-delay', signal?.reason));
      };
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private throwIfAborted(signal: AbortSignal | undefined, providerName: string, model: string): void {
    if (signal?.aborted) {
      throw createAbortProviderError(providerName, model, signal.reason);
    }
  }

  private createLinkedAbortController(signal?: AbortSignal): LinkedAbortController {
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);

    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener('abort', abort, { once: true });
    }

    return {
      controller,
      cleanup: () => signal?.removeEventListener('abort', abort),
    };
  }
}

/** The context one attempt hands its provider: the operation's, with the attempt's signal and deadline. */
function callContextOf(options: ExecutionOptions, attempt: AttemptContext, providerName: string): ProviderCallContext {
  const credential = options.callContext?.credential;
  return {
    ...options.callContext,
    requestId: options.callContext?.requestId ?? generateRequestId(),
    signal: attempt.signal,
    ...(attempt.deadline !== undefined ? { deadline: attempt.deadline } : {}),
    // Bound to the name the attempt was routed under, whatever the adapter calls itself.
    ...(credential ? { credential: () => credential(providerName) } : {}),
  };
}

/** Every attempt a decision describes, the first one carrying the decision's own limits. */
function attemptsOf(decision: RouteDecision): RouteAttempt[] {
  return [{ providerName: decision.providerName, model: decision.model, ...decision.primary }, ...decision.fallbacks];
}

/** The most retries an attempt can take: the request's policy, or its rate-limit policy if larger. */
function maxRetriesFor(attempt: RouteAttempt, retry: Required<RetryConfig>): number {
  return Math.max(retry.maxRetries, attempt.rateLimit?.maxRetries ?? 0);
}

/** An attempt that failed, as a response records it. */
function failureOf(attempt: RouteAttempt, error: unknown): ResponseAttempt {
  const category = error instanceof NexusProviderError ? error.category : undefined;
  return {
    provider: attempt.providerName,
    model: attempt.model,
    error: error instanceof Error ? error.message : String(error),
    ...(category ? { category } : {}),
    at: new Date().toISOString(),
  };
}

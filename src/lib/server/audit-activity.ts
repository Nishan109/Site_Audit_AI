import { addAbortListener } from "node:events";
import type {
  InitialReviewTiming,
  ReviewStageEvent,
  ReviewStageId,
  ReviewStageOutcome,
} from "../review-progress";
import { AuditError } from "./errors";

export function auditActivity(
  signal: AbortSignal,
  emit?: (event: ReviewStageEvent) => void,
) {
  const started = performance.now();
  const stages: InitialReviewTiming["stages"] = [];

  const activity = {
    async run<T>(
      stage: ReviewStageId,
      operation: () => T | Promise<T>,
      outcome: (result: T) => ReviewStageOutcome = () => ({
        status: "complete",
      }),
    ): Promise<T> {
      signal.throwIfAborted();
      const start = performance.now();
      emit?.({ type: "stage_started", stage });
      try {
        const result = await operation();
        signal.throwIfAborted();
        const details = outcome(result);
        const durationMs = Math.round(performance.now() - start);
        if (details.status !== "failed")
          stages.push({ stage, durationMs, status: details.status });
        emit?.({ ...details, type: "stage_settled", stage, durationMs });
        return result;
      } catch (error) {
        if (!signal.aborted)
          emit?.({
            type: "stage_settled",
            stage,
            status: "failed",
            durationMs: Math.round(performance.now() - start),
          });
        throw error;
      }
    },
    async runTimed<T>(
      stage: ReviewStageId,
      budgetMs: number,
      operation: (signal: AbortSignal) => Promise<T>,
      outcome: (result: T) => ReviewStageOutcome = () => ({ status: "complete" }),
    ): Promise<T | null> {
      return activity.run(
        stage,
        async () => {
          const budget = AbortSignal.timeout(budgetMs);
          const scoped = AbortSignal.any([signal, budget]);
          const interrupted = Promise.withResolvers<never>();
          const listener = addAbortListener(scoped, () =>
            interrupted.reject(scoped.reason),
          );
          try {
            const result = await Promise.race([
              Promise.resolve().then(() => {
                scoped.throwIfAborted();
                return operation(scoped);
              }),
              interrupted.promise,
            ]);
            scoped.throwIfAborted();
            return result;
          } catch (error) {
            signal.throwIfAborted();
            if (
              budget.aborted ||
              (error instanceof AuditError && error.code === "AI_TIMEOUT")
            ) return null;
            throw error;
          } finally {
            listener[Symbol.dispose]();
          }
        },
        (result) => result === null ? { status: "unavailable" } : outcome(result),
      );
    },
    timing(): InitialReviewTiming {
      return { durationMs: Math.round(performance.now() - started), stages };
    },
  };
  return activity;
}

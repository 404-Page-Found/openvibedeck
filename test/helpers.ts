import type { ExecOptions, ExecResult, ProcessRunner, SpawnSpec } from '../src/util/exec.js';

export interface FakeRunner {
  runner: ProcessRunner;
  calls: SpawnSpec[];
}

/** A ProcessRunner that records every call and answers from `respond`. */
export function fakeRunner(
  respond: (spec: SpawnSpec, options: ExecOptions) => Partial<ExecResult> | Promise<Partial<ExecResult>> = () => ({}),
): FakeRunner {
  const calls: SpawnSpec[] = [];
  return {
    calls,
    runner: async (spec, options = {}) => {
      calls.push(spec);
      return { code: 0, stdout: '', stderr: '', ...(await respond(spec, options)) };
    },
  };
}

import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Masker } from '../../config/secrets/index.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import { commandRuns, runs } from '../../db/schema/index.js';
import { ApiError } from '../errors.js';
import type { StreamRegistry } from './channel.js';
import { SseChannel, type SseTimers } from './channel.js';
import { parseLastEventId, sessionKeyOf } from './events.js';
import { parsePlainLine, parseStreamLine, type LogEntry } from './log-entries.js';
import { fileSize, readLinesFrom, tailStart, type TailLine } from './log-tail.js';

// 12 10.3절 `GET /runs/{id}/stream`, `GET /command-runs/{id}/stream`.
// `id`는 로그 파일의 바이트 위치다. run은 `stream.jsonl`과 `stderr.log` 두 파일이라 `<stream>.<stderr>`
// 형식으로 둘의 위치를 함께 싣고, 명령 실행은 파일이 하나라 정수 하나다. `events` 테이블에는 쓰지 않는다.

export const LOG_POLL_MS = 500;
/** 재연결 위치가 없을 때 처음 보내는 항목(줄) 수 */
export const INITIAL_TAIL_LINES = 200;

export interface RunLogDeps {
  repo: RepoDeps;
  dataRoot: string;
  timers: SseTimers;
  registry: StreamRegistry;
  masker?: Masker;
  isSessionActive?: (sessionId: string) => boolean;
}

interface Source {
  path: string;
  parse: (line: string, at: number) => LogEntry[];
}

interface Target {
  status: string;
  exitCode: number | null;
  sources: Source[];
}

/** `<dataRoot>` 밖을 가리키는 경로는 읽지 않는다(DB 값이 오염돼도 임의 파일을 내보내지 않음). */
function safeResolve(dataRoot: string, p: string): string | null {
  const abs = path.resolve(dataRoot, p);
  const rel = path.relative(path.resolve(dataRoot), abs);
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : abs;
}

function loadTarget(d: RunLogDeps, kind: 'run' | 'command', id: string): Target | null {
  if (kind === 'run') {
    const r = d.repo.db.select().from(runs).where(eq(runs.id, id)).get();
    if (!r) return null;
    const dir = safeResolve(d.dataRoot, r.logDir);
    return {
      status: r.status,
      exitCode: r.exitCode,
      sources: dir
        ? [
            { path: path.join(dir, 'stream.jsonl'), parse: parseStreamLine },
            {
              path: path.join(dir, 'stderr.log'),
              parse: (l, at) => parsePlainLine(l, 'stderr', at),
            },
          ]
        : [],
    };
  }
  const c = d.repo.db.select().from(commandRuns).where(eq(commandRuns.id, id)).get();
  if (!c) return null;
  const file = safeResolve(d.dataRoot, c.logPath);
  return {
    status: c.status,
    exitCode: c.exitCode,
    sources: file ? [{ path: file, parse: (l, at) => parsePlainLine(l, 'output', at) }] : [],
  };
}

function currentState(d: RunLogDeps, kind: 'run' | 'command', id: string) {
  if (kind === 'run') {
    const r = d.repo.db
      .select({ status: runs.status, exitCode: runs.exitCode })
      .from(runs)
      .where(eq(runs.id, id))
      .get();
    return r ?? null;
  }
  return (
    d.repo.db
      .select({ status: commandRuns.status, exitCode: commandRuns.exitCode })
      .from(commandRuns)
      .where(eq(commandRuns.id, id))
      .get() ?? null
  );
}

/** `Last-Event-ID`를 파일별 위치로 푼다. 형식이 맞지 않으면 null(처음부터 꼬리 200줄). */
export function parseLogPositions(value: string | undefined, files: number): number[] | null {
  if (value === undefined || value.trim() === '') return null;
  const parts = value.trim().split('.');
  if (parts.length > files || parts.length === 0) return null;
  const out: number[] = [];
  for (let i = 0; i < files; i++) {
    const n = parseLastEventId(parts[i] ?? '0');
    if (n === null || Number.isNaN(n)) return null;
    out.push(n);
  }
  return out;
}

export function registerRunLogStreams(api: FastifyInstance, d: RunLogDeps): void {
  const handler =
    (kind: 'run' | 'command') =>
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const { id } = request.params;
      const target = loadTarget(d, kind, id);
      if (!target) throw new ApiError('not_found', '실행 기록을 찾을 수 없습니다.');
      const sizes = await Promise.all(target.sources.map((s) => fileSize(s.path)));
      const anyFile = sizes.some((s) => s !== null);
      // 끝난 실행의 로그가 보관 기간 지나 지워졌으면 410. 진행 중이면 파일이 생길 때까지 기다린다.
      if (!anyFile && target.status !== 'running') {
        throw new ApiError('log_expired', '로그가 보관 기간이 지나 삭제되었습니다.');
      }

      // 브라우저 자동 재연결은 헤더로, 화면이 직접 다시 연 연결은 `?lastEventId=`로 위치를 보낸다.
      const header = request.headers['last-event-id'];
      const queryId = (request.query as { lastEventId?: unknown } | undefined)?.lastEventId;
      const resumeFrom =
        typeof header === 'string' && header !== ''
          ? header
          : typeof queryId === 'string'
            ? queryId
            : undefined;
      const positions =
        parseLogPositions(resumeFrom, target.sources.length) ??
        (await Promise.all(
          target.sources.map((s, i) =>
            sizes[i] === null ? 0 : tailStart(s.path, INITIAL_TAIL_LINES),
          ),
        ));

      const release = d.registry.acquire(sessionKeyOf(request));
      const sessionId = request.authSession?.id;
      const ch = SseChannel.open(request, reply, {
        timers: d.timers,
        release,
        ...(sessionId && d.isSessionActive
          ? { isActive: () => d.isSessionActive?.(sessionId) ?? true }
          : {}),
      });

      const idOf = (): string => positions.join('.');
      const emitLine = (src: Source, line: TailLine, index: number): void => {
        positions[index] = line.end;
        const entries = src.parse(line.text, d.repo.clock.now());
        for (const e of entries) {
          const text = d.masker ? d.masker.maskSafe(e.text) : e.text;
          ch.send({ id: idOf(), event: 'log.entry', data: JSON.stringify({ ...e, text }) });
        }
        if (entries.length === 0) {
          // 항목이 없는 줄도 위치는 앞으로 간다(다음 항목의 id에 반영됨).
        }
      };

      let busy = false;
      let finished = false;
      const tick = async (): Promise<void> => {
        if (busy || finished || ch.isClosed) return;
        busy = true;
        try {
          // 종료 여부를 먼저 읽고 그 뒤에 파일을 끝까지 읽어, 끝난 run의 마지막 출력을 빠뜨리지 않는다.
          const state = currentState(d, kind, id);
          const ended = state === null || state.status !== 'running';
          for (let i = 0; i < target.sources.length && !ch.isClosed; i++) {
            const src = target.sources[i];
            if (!src) continue;
            for (;;) {
              const r = await readLinesFrom(src.path, positions[i] ?? 0, ended);
              for (const line of r.lines) emitLine(src, line, i);
              if (r.lines.length === 0 || ch.isClosed) break;
            }
          }
          if (ended && !ch.isClosed) {
            finished = true;
            ch.send({
              id: idOf(),
              event: 'log.end',
              data: JSON.stringify({
                status: state?.status ?? target.status,
                exitCode: state?.exitCode ?? target.exitCode,
              }),
            });
            ch.close();
          }
        } catch {
          ch.close();
        } finally {
          busy = false;
        }
      };
      const stop = d.timers.every(LOG_POLL_MS, () => void tick());
      ch.onClose(stop);
      await tick();
      return reply;
    };

  api.get<{ Params: { id: string } }>('/runs/:id/stream', handler('run'));
  api.get<{ Params: { id: string } }>('/command-runs/:id/stream', handler('command'));
}

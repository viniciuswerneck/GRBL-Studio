/**
 * Validação do que chega ao main pelo IPC antes de virar comando de máquina.
 *
 * O renderer roda isolado, mas o main não confia nele: um `x` que chegue como
 * texto vira G-code (`$J=G91 X1 M3 S1000…`), um `NaN` vira `XNaN` (o GRBL
 * recusa no meio do jog) e uma ação de override desconhecida viraria um byte de
 * tempo real indefinido. Funções puras, sem Electron, testadas em
 * `tests/ipc-guards.test.ts`.
 */
import type { JogCommand, OverrideAction, RapidOverrideLevel } from './types';

/** Maior deslocamento/coordenada aceito (mm): nenhuma mesa chega perto. */
const MAX_COORD_MM = 100_000;
/** Maior velocidade de jog aceita (mm/min). */
const MAX_FEED_MM_MIN = 1_000_000;

const OVERRIDE_ACTIONS: ReadonlySet<string> = new Set<OverrideAction>([
  'reset',
  'plus10',
  'minus10',
  'plus1',
  'minus1',
]);

const RAPID_LEVELS: ReadonlySet<string> = new Set<RapidOverrideLevel>([
  'default',
  'medium',
  'low',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCoord(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Math.abs(value) <= MAX_COORD_MM
  );
}

/** Jog vindo da UI, ou `null` se algum campo for inválido. */
export function parseJogCommand(value: unknown): JogCommand | null {
  if (!isRecord(value)) return null;
  const out: JogCommand = {};
  for (const axis of ['x', 'y', 'z'] as const) {
    const v = value[axis];
    if (v === undefined) continue;
    if (!isCoord(v)) return null;
    out[axis] = v;
  }
  if (value.feed !== undefined) {
    const f = value.feed;
    if (
      typeof f !== 'number' ||
      !Number.isFinite(f) ||
      f <= 0 ||
      f > MAX_FEED_MM_MIN
    ) {
      return null;
    }
    out.feed = f;
  }
  if (value.useDollarJog !== undefined) {
    if (typeof value.useDollarJog !== 'boolean') return null;
    out.useDollarJog = value.useDollarJog;
  }
  return out;
}

/** Ponto de origem (G92); eixos ausentes valem 0. `null` se inválido. */
export function parseOrigin(
  value: unknown,
): { x: number; y: number; z: number } | null {
  if (value === undefined) return { x: 0, y: 0, z: 0 };
  if (!isRecord(value)) return null;
  const out = { x: 0, y: 0, z: 0 };
  for (const axis of ['x', 'y', 'z'] as const) {
    const v = value[axis];
    if (v === undefined) continue;
    if (!isCoord(v)) return null;
    out[axis] = v;
  }
  return out;
}

export function isOverrideAction(value: unknown): value is OverrideAction {
  return typeof value === 'string' && OVERRIDE_ACTIONS.has(value);
}

export function isRapidLevel(value: unknown): value is RapidOverrideLevel {
  return typeof value === 'string' && RAPID_LEVELS.has(value);
}

/** Pedido de início de job: lista de linhas (texto) e nome opcional. */
export function parseJobStart(
  value: unknown,
): { lines: string[]; name?: string } | null {
  if (!isRecord(value)) return null;
  const { lines, name } = value;
  if (!Array.isArray(lines)) return null;
  if (!lines.every((l): l is string => typeof l === 'string')) return null;
  if (name !== undefined && typeof name !== 'string') return null;
  return name === undefined ? { lines } : { lines, name };
}

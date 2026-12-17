import { describe, expect, it } from 'vitest';
import {
  parseJobStart,
  parseJogCommand,
  parseOrigin,
  isOverrideAction,
  isRapidLevel,
} from '../src/shared/ipcGuards';

// O main não confia no que chega pelo IPC: um valor fora do tipo viraria
// G-code (`X${x}` com texto injeta comandos) ou byte de tempo real indefinido.
describe('parseJogCommand', () => {
  it('aceita jog válido', () => {
    expect(parseJogCommand({ x: 1.5, feed: 600 })).toEqual({
      x: 1.5,
      feed: 600,
    });
    expect(parseJogCommand({ y: -10, z: 0.1, useDollarJog: false })).toEqual({
      y: -10,
      z: 0.1,
      useDollarJog: false,
    });
  });

  it('recusa texto, NaN, infinito e exageros', () => {
    expect(parseJogCommand({ x: '1 M3 S1000' })).toBeNull();
    expect(parseJogCommand({ x: Number.NaN })).toBeNull();
    expect(parseJogCommand({ x: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseJogCommand({ x: 1e7 })).toBeNull();
    expect(parseJogCommand({ x: 1, feed: 0 })).toBeNull();
    expect(parseJogCommand({ x: 1, feed: -5 })).toBeNull();
    expect(parseJogCommand({ x: 1, useDollarJog: 'yes' })).toBeNull();
    expect(parseJogCommand(null)).toBeNull();
    expect(parseJogCommand('G0 X1')).toBeNull();
  });
});

describe('parseOrigin', () => {
  it('aceita números e ausência', () => {
    expect(parseOrigin({})).toEqual({ x: 0, y: 0, z: 0 });
    expect(parseOrigin({ x: 2, y: -3.25 })).toEqual({ x: 2, y: -3.25, z: 0 });
    expect(parseOrigin(undefined)).toEqual({ x: 0, y: 0, z: 0 });
  });

  it('recusa o que não for número finito', () => {
    expect(parseOrigin({ x: '0 M3' })).toBeNull();
    expect(parseOrigin({ y: Number.NaN })).toBeNull();
    expect(parseOrigin('x')).toBeNull();
  });
});

describe('overrides', () => {
  it('só aceita as ações conhecidas', () => {
    for (const a of ['reset', 'plus10', 'minus10', 'plus1', 'minus1']) {
      expect(isOverrideAction(a)).toBe(true);
    }
    expect(isOverrideAction('plus100')).toBe(false);
    expect(isOverrideAction('toString')).toBe(false);
    expect(isOverrideAction(1)).toBe(false);
    expect(isRapidLevel('medium')).toBe(true);
    expect(isRapidLevel('high')).toBe(false);
    expect(isRapidLevel(undefined)).toBe(false);
  });
});

describe('parseJobStart', () => {
  it('aceita lista de linhas e nome opcional', () => {
    expect(parseJobStart({ lines: ['G0 X0', 'G1 X1'], name: 'a' })).toEqual({
      lines: ['G0 X0', 'G1 X1'],
      name: 'a',
    });
    expect(parseJobStart({ lines: [] })).toEqual({ lines: [] });
  });

  it('recusa linhas que não sejam texto', () => {
    expect(parseJobStart({ lines: 'G0 X0' })).toBeNull();
    expect(parseJobStart({ lines: ['G0', 1] })).toBeNull();
    expect(parseJobStart({ lines: ['G0'], name: 3 })).toBeNull();
    expect(parseJobStart(null)).toBeNull();
  });
});

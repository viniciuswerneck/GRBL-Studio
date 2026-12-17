import { describe, expect, it } from 'vitest';
import {
  classifyLine,
  formatPosition,
  isStatusReport,
  parseSettingLine,
  parseSettings,
  parseStatusReport,
  sanitizeLine,
  splitLines,
} from '../src/shared/protocol';

describe('isStatusReport', () => {
  it('detecta linhas <...>', () => {
    expect(isStatusReport('<Idle|MPos:0.000,0.000,0.000>')).toBe(true);
    expect(isStatusReport('  <Idle>')).toBe(true);
    expect(isStatusReport('ok')).toBe(false);
    expect(isStatusReport('$G')).toBe(false);
  });
});

describe('parseStatusReport', () => {
  it('faz o parse de status Idle completo', () => {
    const s = parseStatusReport(
      '<Idle|MPos:0.000,0.000,0.000|FS:0,0|WCO:0.000,0.000,0.000>',
    );
    expect(s).not.toBeNull();
    expect(s!.state).toBe('Idle');
    expect(s!.mpos).toEqual({ x: 0, y: 0, z: 0 });
    expect(s!.fs).toEqual({ feed: 0, spindle: 0 });
    expect(s!.wco).toEqual({ x: 0, y: 0, z: 0 });
  });

  it('faz o parse de Run com overrides e buffer', () => {
    const s = parseStatusReport(
      '<Run|MPos:12.340,5.000,0.000|FS:1200,0|Ov:100,100,100|Bf:14,128>',
    );
    expect(s!.state).toBe('Run');
    expect(s!.mpos).toEqual({ x: 12.34, y: 5, z: 0 });
    expect(s!.fs!.feed).toBe(1200);
    expect(s!.ov).toEqual([100, 100, 100]);
    expect(s!.bf).toEqual({ planned: 14, rx: 128 });
  });

  it('lida com WPos e Pn', () => {
    const s = parseStatusReport('<Jog|WPos:1.000,2.000,3.000|Pn:XY>');
    expect(s!.state).toBe('Jog');
    expect(s!.wpos).toEqual({ x: 1, y: 2, z: 3 });
    expect(s!.pn).toBe('XY');
  });

  it('não quebra com estado desconhecido nem campos estranhos', () => {
    const s = parseStatusReport('<Foobar|MPos:bad|Xyz:1>');
    expect(s!.state).toBe('Unknown');
    expect(s!.mpos).toBeUndefined();
    expect(s!.extra).toEqual({ Xyz: '1' });
  });

  it('retorna null para não-status', () => {
    expect(parseStatusReport('ok')).toBeNull();
    expect(parseStatusReport('<Idle')).toBeNull();
  });

  it('aceita MPos sem Z', () => {
    const s = parseStatusReport('<Idle|MPos:1.000,2.000>');
    expect(s!.mpos).toEqual({ x: 1, y: 2, z: 0 });
  });
});

describe('classifyLine', () => {
  it('classifica ok, error, alarm, message, setting, welcome', () => {
    expect(classifyLine('ok').kind).toBe('ok');
    expect(classifyLine('@ok').kind).toBe('ok');
    expect(classifyLine('ok\r')).toEqual({ kind: 'ok', text: 'ok' });

    const err = classifyLine('error:9');
    expect(err.kind).toBe('error');
    expect(err.code).toBe(9);
    expect(err.message).toMatch(/alarme ou jog/i);

    const alarm = classifyLine('ALARM:1');
    expect(alarm.kind).toBe('alarm');
    expect(alarm.code).toBe(1);
    expect(alarm.message).toMatch(/hard limit/i);

    expect(classifyLine('[MSG:Check Limits]').kind).toBe('message');
    expect(classifyLine('[MSG:Check Limits]').message).toBe('Check Limits');
    expect(classifyLine('$110=1200.000').kind).toBe('setting');
    expect(classifyLine("Grbl 1.1f ['$' for help]").kind).toBe('welcome');
  });

  it('não confunde `error:`/`ALARM:` que citam “ok” com um ACK', () => {
    // Um `ok` não ancorado liberaria a janela de envio antes da hora.
    expect(classifyLine('error:9 not ok').kind).toBe('error');
    expect(classifyLine('error:9 not ok').code).toBe(9);
    expect(classifyLine('ALARM:1 ok').kind).toBe('alarm');
    expect(classifyLine('ALARM:1 ok').code).toBe(1);
  });

  it('trata alarme/erro sem código', () => {
    const alarm = classifyLine('ALARM:');
    expect(alarm.kind).toBe('alarm');
    expect(alarm.code).toBeUndefined();
    expect(alarm.message).toBe('ALARM:');
  });

  it('linha vazia e desconhecida viram other', () => {
    expect(classifyLine('   ').kind).toBe('other');
    expect(classifyLine('qualquer coisa').kind).toBe('other');
  });
});

describe('parseSettingLine / parseSettings', () => {
  it('faz o parse de $n=valor', () => {
    expect(parseSettingLine('$110=1200.000')).toEqual({
      key: 110,
      value: '1200.000',
      number: 1200,
    });
    expect(parseSettingLine('$22=1')).toEqual({
      key: 22,
      value: '1',
      number: 1,
    });
    expect(parseSettingLine('nope')).toBeNull();
  });

  it('monta o mapa de settings', () => {
    const map = parseSettings(['$0=10', '$22=1', 'lixo', '$32=1']);
    expect(map.size).toBe(3);
    expect(map.get(22)!.number).toBe(1);
  });
});

describe('splitLines', () => {
  it('separa linhas completas e preserva o resto', () => {
    const { lines, rest } = splitLines('ok\nALARM:1\nparcial');
    expect(lines).toEqual(['ok', 'ALARM:1']);
    expect(rest).toBe('parcial');
  });

  it('sem newline mantém tudo no rest', () => {
    expect(splitLines('ok')).toEqual({ lines: [], rest: 'ok' });
  });

  it('quebra o `>` do status colado ao `ok` seguinte', () => {
    expect(splitLines('<Idle|MPos:0.000,0.000,0.000>ok\n')).toEqual({
      lines: ['<Idle|MPos:0.000,0.000,0.000>', 'ok'],
      rest: '',
    });
    // Dois status colados, sem `\n` nenhum.
    expect(splitLines('<Idle>ok<Run>').lines).toEqual(['<Idle>', 'ok<Run>']);
  });

  it('não quebra um `>` dentro de uma mensagem', () => {
    expect(splitLines('[MSG:ferramenta > 3 mm]\nok\n')).toEqual({
      lines: ['[MSG:ferramenta > 3 mm]', 'ok'],
      rest: '',
    });
  });

  it('status parcial entre chunks continua no rest', () => {
    expect(splitLines('<Idle|MPos:1.000,2.000,')).toEqual({
      lines: [],
      rest: '<Idle|MPos:1.000,2.000,',
    });
  });
});

describe('formatPosition', () => {
  it('usa 3 casas e em-dash para indefinido', () => {
    expect(formatPosition(1.2399)).toBe('1.240');
    expect(formatPosition(0)).toBe('0.000');
    expect(formatPosition(undefined)).toBe('—');
    expect(formatPosition(Number.NaN)).toBe('—');
  });
});

describe('parseStatusReport — campos parciais', () => {
  it('aceita o campo F (feed sem spindle) preservando o spindle atual', () => {
    const status = parseStatusReport('<Run|MPos:1,2,3|FS:500,255|F:800>')!;
    expect(status.fs).toEqual({ feed: 800, spindle: 255 });
  });

  it('guarda segmentos sem ":" em extra e ignora segmentos vazios', () => {
    const status = parseStatusReport('<Run|MPos:0,0,0|Probe|>')!;
    expect(status.extra.Probe).toBe('');
    expect(Object.keys(status.extra)).toEqual(['Probe']);
  });

  it('reconhece Pn/Bf e preserva chaves desconhecidas', () => {
    const status = parseStatusReport(
      '<Idle|MPos:0,0,0|Pn:XYZ|Bf:12,128|Foo:bar>',
    )!;
    expect(status.pn).toBe('XYZ');
    expect(status.bf).toEqual({ planned: 12, rx: 128 });
    expect(status.extra.Foo).toBe('bar');
  });

  it('cai em Unknown para estado não catálogado', () => {
    expect(parseStatusReport('<Foo|MPos:0,0,0>')!.state).toBe('Unknown');
  });
});

describe('classifyLine — casos de borda', () => {
  it('mensagens do firmware com "ok" não são confundidas com ACK', () => {
    const line = classifyLine('[MSG:Jog ok]');
    expect(line.kind).toBe('message');
    expect(line.message).toBe('Jog ok');
  });

  it('erro sem código numérico mantém o texto cru', () => {
    const line = classifyLine('error:UNKNOWN');
    expect(line.kind).toBe('error');
    expect(line.code).toBeUndefined();
    expect(line.message).toBe('error:UNKNOWN');
  });

  it('código de erro fora do catálogo usa rótulo genérico', () => {
    const line = classifyLine('error:99');
    expect(line.kind).toBe('error');
    expect(line.code).toBe(99);
    expect(line.message).toBe('Erro 99.');
  });

  it('descarta o CR final e classifica linha vazia como other', () => {
    expect(classifyLine('ok\r').kind).toBe('ok');
    expect(classifyLine('   ').kind).toBe('other');
  });
});

describe('regressões encontradas pelo fuzz (entrada corrompida)', () => {
  it('não propaga NaN em Ov/Bf; usa os padrões documentados', () => {
    const full = parseStatusReport('<Idle|Ov:abc,50,|Bf:x,>')!;
    expect(full.ov).toEqual([100, 50, 100]);
    expect(full.bf).toEqual({ planned: 0, rx: 0 });

    const missing = parseStatusReport('<Idle|Ov:|Bf:>')!;
    expect(missing.ov).toEqual([100, 100, 100]);
    expect(missing.bf).toEqual({ planned: 0, rx: 0 });
  });

  it('rejeita posições infinitas (1e999/Infinity) em vez de expor Infinity', () => {
    expect(parseStatusReport('<Idle|MPos:1e999,2,3>')!.mpos).toBeUndefined();
    expect(parseStatusReport('<Idle|WPos:Infinity,2,3>')!.wpos).toBeUndefined();
    expect(parseStatusReport('<Idle|WCO:-Infinity,2,3>')!.wco).toBeUndefined();
  });

  it('não deixa código/código de setting virar Infinity', () => {
    const huge = '9'.repeat(400);
    const error = classifyLine(`error:${huge}`);
    expect(error.kind).toBe('error');
    expect(error.code).toBeUndefined();
    expect(error.message).toBe(`error:${huge}`);

    const alarm = classifyLine(`ALARM:${huge}`);
    expect(alarm.kind).toBe('alarm');
    expect(alarm.code).toBeUndefined();
    expect(alarm.message).toBe(`ALARM:${huge}`);

    expect(parseSettingLine(`$${huge}=1`)).toBeNull();
  });
});

describe('sanitizeLine — o que vai para o GRBL', () => {
  // O GRBL executa `!`, `~`, `?` e bytes 0x80–0xFF como tempo real em
  // QUALQUER posição da linha, inclusive dentro de comentários.
  it('preserva a linha de G-code sem alterar valores', () => {
    expect(sanitizeLine('G1 X10.12345 Y-0.5 F1000 S750')).toBe(
      'G1 X10.12345 Y-0.5 F1000 S750',
    );
    expect(sanitizeLine('$J=G91 X1.000 F600')).toBe('$J=G91 X1.000 F600');
    expect(sanitizeLine('$32=1')).toBe('$32=1');
  });

  it('remove comentários de ponto e vírgula', () => {
    expect(sanitizeLine('; GRBL Studio — desenho vetorial')).toBe('');
    expect(sanitizeLine('G1 X1 Y2 ; pronto!')).toBe('G1 X1 Y2');
  });

  it('remove comentários entre parênteses', () => {
    expect(sanitizeLine('G0 X5 (abas 4 × 2 mm) Y3')).toBe('G0 X5 Y3');
    expect(sanitizeLine('(só comentário)')).toBe('');
    expect(sanitizeLine('$N0=G21 (mm)')).toBe('$N0=G21');
    expect(sanitizeLine('G1 X1 (sem fim; e ponto')).toBe('G1 X1');
  });

  it('descarta bytes de tempo real fora de comentários', () => {
    expect(sanitizeLine('M5!')).toBe('M5');
    expect(sanitizeLine('G1 X1~ Y2?')).toBe('G1 X1 Y2');
    expect(sanitizeLine('G1 X1é')).toBe('G1 X1');
    expect(sanitizeLine('G1\tX1')).toBe('G1 X1');
  });

  it('nunca devolve byte de tempo real', () => {
    const samples = [
      '; GRBL Studio — teste de foco (spot)',
      '; abas 4 × 2 mm (retenção)',
      '; camada 2: Acrílico à laser Ä Å',
      'G1 X1 ; ação!~?',
      'G1 X2 (Ğ→…) F100',
    ];
    for (const sample of samples) {
      const out = sanitizeLine(sample);
      for (const byte of Buffer.from(out, 'utf8')) {
        expect(byte).toBeGreaterThanOrEqual(0x20);
        expect(byte).toBeLessThanOrEqual(0x7e);
        expect([0x21, 0x3f, 0x7e]).not.toContain(byte);
      }
    }
  });
});

describe('parseStatusReport — subestado (Hold:n / Door:n)', () => {
  // O GRBL 1.1 manda `Hold:0`/`Hold:1` e `Door:0`–`Door:3`: o número é o
  // subestado. Antes o estado inteiro virava `Unknown` (pausa e porta aberta
  // sumiam do painel e do vigia de `ok`).
  it('separa estado e subestado', () => {
    const hold = parseStatusReport('<Hold:0|MPos:1.000,2.000,0.000|FS:0,0>');
    expect(hold?.state).toBe('Hold');
    expect(hold?.sub).toBe(0);
    expect(hold?.mpos).toEqual({ x: 1, y: 2, z: 0 });
    const decel = parseStatusReport('<Hold:1|MPos:0.000,0.000,0.000>');
    expect(decel?.state).toBe('Hold');
    expect(decel?.sub).toBe(1);
    const door = parseStatusReport('<Door:2|MPos:0.000,0.000,0.000>');
    expect(door?.state).toBe('Door');
    expect(door?.sub).toBe(2);
  });

  it('estado sem subestado não ganha sub', () => {
    const run = parseStatusReport('<Run|MPos:0.000,0.000,0.000>');
    expect(run?.state).toBe('Run');
    expect(run?.sub).toBeUndefined();
  });

  it('subestado inválido não vira número', () => {
    expect(parseStatusReport('<Hold:x|MPos:0,0,0>')?.sub).toBeUndefined();
    expect(parseStatusReport('<Bogus:1|MPos:0,0,0>')?.state).toBe('Unknown');
  });
});

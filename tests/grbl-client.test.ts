import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GrblClient,
  type TransportLike,
} from '../src/main/services/GrblClient';
import type { ErrorPayload, GrblStatus, JobInfo } from '../src/shared/types';

/** Transporte falso: registra escritas e permite injetar dados. */
class FakeTransport extends EventEmitter implements TransportLike {
  isOpen = false;
  written: string[] = [];
  realtime: number[] = [];

  async open(): Promise<void> {
    this.isOpen = true;
    this.emit('open');
  }
  async writeLine(line: string): Promise<void> {
    this.written.push(line);
  }
  async writeRealtime(byte: number): Promise<void> {
    this.realtime.push(byte);
  }
  async close(): Promise<void> {
    this.isOpen = false;
    this.emit('close');
  }
  feed(data: string): void {
    this.emit('data', data);
  }
}

function setup(overrides: { stallMs?: number } = {}) {
  const fake = new FakeTransport();
  const client = new GrblClient({
    statusPollMs: 100000,
    stallMs: overrides.stallMs ?? 100000,
    transportFactory: () => fake,
  });
  return { fake, client };
}

const CONNECT = { path: '/dev/fake', baudRate: 115200 };

afterEach(() => {
  vi.useRealTimers();
});

describe('GrblClient — conexão', () => {
  it('emite connection connected/disconnected', async () => {
    const { client } = setup();
    const events: string[] = [];
    client.on('connection', (c) => events.push(c));
    await client.connect(CONNECT);
    await client.disconnect();
    expect(events).toEqual(['connecting', 'connected', 'disconnected']);
  });

  it('propaga falha de abertura', async () => {
    const failing = new GrblClient({
      transportFactory: () => {
        const t = new FakeTransport();
        t.open = () => Promise.reject(new Error('permission denied'));
        return t;
      },
    });
    await expect(failing.connect(CONNECT)).rejects.toThrow('permission denied');
  });
});

describe('GrblClient — comandos avulsos (um por vez)', () => {
  it('só envia a próxima linha após o "ok"', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    client.sendLine('G0 X0');
    client.sendLine('G0 X1');
    expect(fake.written).toEqual(['G0 X0']);

    fake.feed('ok\n');
    expect(fake.written).toEqual(['G0 X0', 'G0 X1']);

    fake.feed('ok\n');
    expect(fake.written).toEqual(['G0 X0', 'G0 X1']);
  });

  it('registra console out/in', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const dirs: string[] = [];
    client.on('console', (l) => dirs.push(l.direction));

    client.sendLine('$G');
    fake.feed('ok\n');
    expect(dirs).toContain('out');
    expect(dirs).toContain('in');
  });
});

describe('GrblClient — job', () => {
  it('emite progresso e finaliza', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    const progress: Array<{ sent: number; total: number }> = [];
    const jobs: JobInfo[] = [];
    client.on('progress', (p) => progress.push(p));
    client.on('job', (j) => jobs.push(j));

    client.startJob(['G1 X1', 'G1 X2', 'G1 X3'], 'teste');
    // A janela manda as linhas curtas de uma vez (contagem de caracteres)…
    expect(fake.written).toEqual(['G1 X1', 'G1 X2', 'G1 X3']);

    // …mas o job só termina quando **todos** os `ok` chegam: `sent` chega ao
    // total ao enviar a última linha, não ao executá-la.
    fake.feed('ok\n');
    expect(jobs.at(-1)!.state).toBe('running');
    fake.feed('ok\n');
    fake.feed('ok\n');

    expect(progress.at(-1)).toEqual({ sent: 3, total: 3 });
    expect(jobs.at(-1)!.state).toBe('finished');
    expect(fake.written).toEqual(['G1 X1', 'G1 X2', 'G1 X3']);
  });

  it('limita os eventos de progresso mas sempre entrega o final', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    const progress: Array<{ sent: number; total: number }> = [];
    client.on('progress', (p) => progress.push(p));

    // 50 linhas com os `ok` em rajada (muito mais rápido que o intervalo de
    // 100 ms): o renderer não pode receber 50 eventos de IPC.
    const lines = Array.from({ length: 50 }, (_, i) => `G1 X${i}`);
    client.startJob(lines, 'teste');
    for (let i = 0; i < lines.length; i++) fake.feed('ok\n');

    expect(progress.length).toBeLessThan(10);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    // O último evento sempre chega, com o total correto (barra anda até o fim).
    expect(progress.at(-1)).toEqual({ sent: 50, total: 50 });
    // E `sent` nunca anda para trás.
    const sent = progress.map((p) => p.sent);
    expect([...sent].sort((a, b) => a - b)).toEqual(sent);
  });

  it('aborta o job em "error:N"', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));

    client.startJob(['G1 X1', 'G1 X2']);
    // A janela já colocou as duas linhas em voo; o que ainda estava na fila do
    // job é descartado no aborto e nada mais do job é enviado.
    const written = [...fake.written];
    fake.feed('error:9\n');

    expect(jobs.at(-1)!.state).toBe('aborted');
    expect(jobs.at(-1)!.error).toMatch(/alarme ou jog/i);
    fake.feed('ok\n');
    fake.feed('ok\n');
    expect(fake.written).toEqual(written);
  });

  it('alarme limpa a fila e aborta', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));

    client.startJob(['G1 X1', 'G1 X2', 'G1 X3']);
    fake.feed('ALARM:1\n');

    expect(jobs.at(-1)!.state).toBe('aborted');
    // O alarme descarta o que estava em voo: a fila retoma de imediato.
    client.sendLine('$X'); // fila aceita novos comandos avulsos
    expect(fake.written).toEqual(['G1 X1', 'G1 X2', 'G1 X3', '$X']);
  });

  it('alarme traz a ação recomendada catalogada (RF-STA-4)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: { code?: number; solution?: string }[] = [];
    client.on('error', (e) => errors.push(e));
    fake.feed('ALARM:1\n');
    expect(errors.at(-1)!.code).toBe(1);
    expect(errors.at(-1)!.solution).toBeTruthy();
  });
});

describe('GrblClient — janela de envio (contagem de caracteres)', () => {
  it('mantém linhas em voo até o orçamento do buffer RX', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    // `G1 X000 Y1.234 S500` = 19 bytes + '\n' = 20; o buffer RX padrão (128)
    // menos a margem = 120, então cabem 6 linhas em voo (120/20).
    const lines = Array.from(
      { length: 50 },
      (_, i) => `G1 X${String(i).padStart(3, '0')} Y1.234 S500`,
    );
    client.startJob(lines, 'janela');
    expect(fake.written.length).toBe(6);

    // Cada `ok` libera exatamente o espaço de uma linha.
    fake.feed('ok\n');
    expect(fake.written.length).toBe(7);

    for (let i = 0; i < 60; i++) fake.feed('ok\n');
    expect(fake.written.length).toBe(50);
  });

  it('limita as linhas em voo à profundidade do planner', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    // Linhas curtas (6 B) caberiam 20 na janela de 120 B; o teto do planner
    // (16 blocos → 15 linhas) evita encher a fila da máquina de uma vez.
    client.startJob(
      Array.from({ length: 50 }, () => 'G1 X1'),
      'janela',
    );
    expect(fake.written.length).toBe(15);
  });

  it('usa o buffer RX informado pela máquina ([OPT:…])', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    fake.feed('[OPT:V,15,256]\n'); // GRBL com buffer RX de 256 bytes

    // 20 bytes/linha: 248/20 = 12 em voo (contra 6 com o buffer padrão de 128).
    const lines = Array.from(
      { length: 100 },
      (_, i) => `G1 X${String(i).padStart(3, '0')} Y1.234 S500`,
    );
    client.startJob(lines, 'janela');
    expect(fake.written.length).toBe(12);
  });

  it('nunca envia linha maior que o buffer RX (aborta o job)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e) => errors.push(e.message));

    // Mais de 128 B de G-code de verdade (comentário não conta: é removido
    // antes do envio): não cabe no buffer — enviar estouraria o buffer e o
    // GRBL perderia caracteres no meio (G-code corrompido). Melhor falhar alto.
    const long = `G1 X${'1'.repeat(200)}`;
    client.startJob(['G1 X1', long, 'G1 X2'], 'longa');

    expect(fake.written).toEqual(['G1 X1']); // a longa nunca sai
    expect(errors.join(' ')).toMatch(/Linha longa demais/);

    // Job abortado: as linhas seguintes não são enviadas nem com `ok` chegando.
    fake.feed('ok\n');
    expect(fake.written).toEqual(['G1 X1']);
  });

  it('rejeita a consulta enfileirada quando um job começa', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    client.sendLine('G1 X1'); // ocupa a janela…
    const pending = client.query('$$'); // …então a consulta fica só na fila
    const rejected = expect(pending).rejects.toThrow('Consulta cancelada');

    client.startJob(['G1 X2'], 'novo');
    await rejected;

    expect(fake.written).not.toContain('$$');
    expect(fake.written).toContain('G1 X2');
  });

  it('não mistura consulta com linhas do job em voo', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1', 'G1 X2'], 'janela');

    const pending = client.query('$$');
    expect(fake.written).toEqual(['G1 X1', 'G1 X2']); // consulta espera a janela

    fake.feed('ok\n');
    fake.feed('ok\n');
    expect(fake.written.at(-1)).toBe('$$');

    fake.feed('[SETTING:x]\n');
    fake.feed('ok\n');
    await expect(pending).resolves.toEqual(['[SETTING:x]']);
  });
});

describe('GrblClient — tempo real', () => {
  it('pause/resume usam bytes de tempo real (sem newline)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    client.startJob(['G1 X1', 'G1 X2']);
    expect(fake.written).toEqual(['G1 X1', 'G1 X2']);

    const sent = fake.written.length;
    client.pauseJob();
    expect(fake.realtime).toContain(0x21); // '!'
    expect(fake.written.length).toBe(sent);

    // Em pausa o envio do job para: os `ok` que chegam não liberam mais linhas
    // nem concluem o job (a máquina ainda tem movimento no buffer).
    fake.feed('ok\n');
    fake.feed('ok\n');
    expect(fake.written.length).toBe(sent);
    expect(jobs.at(-1)!.state).toBe('paused');

    client.resumeJob();
    expect(fake.realtime).toContain(0x7e); // '~'
    expect(jobs.at(-1)!.state).toBe('finished');
  });

  it('override de feed emite bytes 0x90-0x94', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.overrideFeed('plus10');
    client.overrideFeed('reset');
    expect(fake.realtime).toEqual([0x91, 0x90]);
  });

  it('override de potência (spindle) emite bytes 0x99-0x9d', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.overrideSpindle('plus1');
    client.overrideSpindle('minus10');
    client.overrideSpindle('reset');
    expect(fake.realtime).toEqual([0x9c, 0x9b, 0x99]);
  });

  it('override rápido emite bytes 0x95-0x97 (3 níveis)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.overrideRapid('medium');
    client.overrideRapid('low');
    client.overrideRapid('default');
    expect(fake.realtime).toEqual([0x96, 0x97, 0x95]);
  });

  it('stopJob envia soft reset (0x18) depois do Feed Hold', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    client.stopJob();
    fake.feed('<Hold:0|MPos:0.000,0.000,0.000>\n');
    expect(fake.realtime).toEqual([0x21, 0x3f, 0x18]);
  });

  it('cancelJog emite 0x85 (jog contínuo — RF-JOG-2)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.cancelJog();
    expect(fake.realtime).toEqual([0x85]);
  });

  it('jog usa o modo dedicado ($J=) por padrão', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.jog({ x: 1, y: -2, feed: 500 });
    expect(fake.written).toEqual(['$J=G91 X1 Y-2 F500']);
  });

  it('`useDollarJog: false` manda G91 / G0 / G90 em três linhas', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.jog({ x: 5, feed: 500, useDollarJog: false });
    // Uma linha por vez: o GRBL não garante a ordem modal se vierem juntas.
    expect(fake.written).toEqual(['G91']);
    fake.feed('ok\n');
    expect(fake.written).toEqual(['G91', 'G0 X5 F500']);
    fake.feed('ok\n');
    expect(fake.written).toEqual(['G91', 'G0 X5 F500', 'G90']);
  });

  it('cai para G91/G0/G90 quando o firmware recusa `$J=` (error:3)', async () => {
    // O `$J=` é **opcional** no GRBL 1.1. Não foi observado na C1 (o jog
    // dedicado funciona lá, `PLANO_MAQUINA` §11.3), mas a opção documentada
    // `useDollarJog` não podia continuar sendo ignorada, e um firmware que
    // recuse o modo dedicado não pode repetir o erro a cada jog.
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: ErrorPayload[] = [];
    client.on('error', (err) => errors.push(err));

    client.jog({ x: 1, feed: 500 });
    expect(fake.written).toEqual(['$J=G91 X1 F500']);
    fake.feed('error:3\n');

    const last = errors.at(-1)!;
    expect(last.code).toBe(3);
    expect(last.kind).toBe('error');
    expect(last.command).toBe('$J=G91 X1 F500');
    expect(last.message).toMatch(/não implementa o jog dedicado/i);

    // Da segunda vez em diante vai direto no modo relativo — sem novo erro.
    fake.written.length = 0;
    errors.length = 0;
    client.jog({ x: 2, feed: 500 });
    expect(fake.written).toEqual(['G91']);
    fake.feed('ok\n');
    fake.feed('ok\n');
    expect(fake.written).toEqual(['G91', 'G0 X2 F500', 'G90']);
    expect(errors).toEqual([]);
  });

  it('repete a primeira leitura recusada depois de conectar (coleta real: `$I` → `error:3`)', async () => {
    // Evidência da máquina real: em 9 de 9 sessões o `$I` (1ª linha depois de
    // conectar) voltou `error:3`, o painel Máquina saía sem firmware e o
    // histórico ganhava um `code 3` indecifrável.
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: ErrorPayload[] = [];
    const notes: string[] = [];
    client.on('error', (err) => errors.push(err));
    client.on('console', (line) => notes.push(line.text));

    const snapshot = client.snapshot();

    expect(fake.written).toEqual(['$I']);
    fake.feed('error:3\n');
    // Reenviada — e sem virar alarme no histórico.
    expect(fake.written).toEqual(['$I', '$I']);
    fake.feed('[VER:1.3a.20250324:]\n[OPT:H]\nok\n');

    // O resto da coleta segue normalmente.
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    await flush();
    expect(fake.written.at(-1)).toBe('$$');
    fake.feed('$0=3\n$130=150.000\nok\n');
    await flush();
    expect(fake.written.at(-1)).toBe('$#');
    fake.feed('[G54:0.000,0.000,0.000]\nok\n');
    await flush();
    expect(fake.written.at(-1)).toBe('$G');
    fake.feed('[GC:G0 G54]\nok\n');
    await flush();
    expect(fake.written.at(-1)).toBe('$N');
    fake.feed('ok\n');

    const snap = await snapshot;
    expect(snap.build).toEqual(['[VER:1.3a.20250324:]', '[OPT:H]']);
    expect(errors).toEqual([]);
    expect(notes.some((text) => /repetindo uma vez/i.test(text))).toBe(true);
  });

  it('repete a primeira leitura uma única vez por conexão', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: ErrorPayload[] = [];
    client.on('error', (err) => errors.push(err));

    const snapshot = client.snapshot();
    fake.feed('error:3\n'); // 1ª: repetida
    fake.feed('error:3\n'); // 2ª: é erro mesmo

    await expect(snapshot).rejects.toThrow();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.command).toBe('$I');
    expect(errors[0]!.kind).toBe('error');
  });

  it('alarme da máquina marca `kind: "alarm"` (× `error:` do parser)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: ErrorPayload[] = [];
    client.on('error', (err) => errors.push(err));

    fake.feed('ALARM:1\n');
    expect(errors.at(-1)!.kind).toBe('alarm');
    expect(errors.at(-1)!.code).toBe(1);
  });
});

describe('GrblClient — status e parsing', () => {
  it('parseia status report e emite evento', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    let status: GrblStatus | null = null;
    client.on('status', (s) => (status = s));

    fake.feed('<Idle|MPos:1.000,2.000,0.000|FS:0,0>\n');
    expect(status).not.toBeNull();
    expect((status as unknown as GrblStatus).state).toBe('Idle');
    expect(client.getLastStatus()!.mpos).toEqual({ x: 1, y: 2, z: 0 });
  });

  it('lida com linhas chegando em pedaços', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    let status: GrblStatus | null = null;
    client.on('status', (s) => (status = s));

    fake.feed('<Idle|MPos:1.000');
    expect(status).toBeNull();
    fake.feed(',2.000,0.000>\n');
    expect(status).not.toBeNull();
    expect((status as unknown as GrblStatus).mpos!.y).toBe(2);
  });
});

describe('GrblClient — watchdog', () => {
  it('avisa quando a máquina não responde com ok', async () => {
    vi.useFakeTimers();
    const { client } = setup({ stallMs: 5000 });
    await client.connect(CONNECT);

    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));

    client.sendLine('G0 X0');
    vi.advanceTimersByTime(5001);

    expect(errors.some((m) => /não respondeu/.test(m))).toBe(true);
  });

  it('não dispara o vigia com a janela cheia sendo confirmada aos poucos', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));

    // A janela coloca ~20 linhas em voo de uma vez; os `ok` chegam depois, um a
    // cada 200 ms. Um timer por linha (em vez de um único timer reiniciado)
    // dispararia o "stall" no meio do job e travaria o envio.
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    client.startJob(
      Array.from({ length: 30 }, () => 'G1 X1'),
      'janela',
    );
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(200);
      fake.feed('ok\n');
    }

    expect(errors).toEqual([]);
    expect(jobs.at(-1)!.state).toBe('finished');
  });
});

describe('GrblClient — consultas ($$, etc.)', () => {
  it('devolve as linhas até o "ok" (sem incluí-lo)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    const promise = client.query('$$');
    expect(fake.written).toEqual(['$$']);

    fake.feed('$0=10\n$1=25\n$32=0\n');
    fake.feed('ok\n');

    await expect(promise).resolves.toEqual(['$0=10', '$1=25', '$32=0']);
  });

  it('alterna com jobs sem misturar a captura', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);

    const promise = client.query('$G');
    fake.feed('[GC:G0 G54 G17 G21 G90 G94 M5 M9]\n');
    // uma linha de job não deve entrar na consulta
    fake.feed('ok\n');

    await expect(promise).resolves.toEqual([
      '[GC:G0 G54 G17 G21 G90 G94 M5 M9]',
    ]);
  });

  it('rejeita em "error:N"', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const promise = client.query('$88=x');
    fake.feed('error:3\n');
    await expect(promise).rejects.toThrow();
  });

  it('rejeita quando a máquina não responde', async () => {
    vi.useFakeTimers();
    const { client } = setup({ stallMs: 4000 });
    await client.connect(CONNECT);
    const promise = client.query('$I');
    vi.advanceTimersByTime(4001);
    await expect(promise).rejects.toThrow(/não respondeu/);
  });

  it('recusa enquanto desconectado e com consulta em andamento', async () => {
    const { fake, client } = setup();
    await expect(client.query('$$')).rejects.toThrow(/Conecte-se/);

    await client.connect(CONNECT);
    const first = client.query('$$');
    await expect(client.query('$I')).rejects.toThrow(/andamento/);
    fake.feed('ok\n');
    await expect(first).resolves.toEqual([]);
  });
});

describe('GrblClient — porta morta (§11.6.4)', () => {
  it('avisa e desconecta quando a máquina para de responder ao `?`', async () => {
    // Coleta real (21:38): depois do `ALARM:1` de fim de curso o controlador
    // reiniciou, o CDC re-enumerou e o app ficou **46 s** "conectado" numa porta
    // morta, até um write devolver `bad file descriptor` (6 logs com o mesmo fim).
    vi.useFakeTimers();
    const fake = new FakeTransport();
    const client = new GrblClient({
      statusPollMs: 50,
      statusSilenceMs: 200,
      stallMs: 100000,
      transportFactory: () => fake,
    });
    const conns: string[] = [];
    const errors: ErrorPayload[] = [];
    client.on('connection', (c) => conns.push(c));
    client.on('error', (err) => errors.push(err));

    await client.connect(CONNECT);
    // A máquina responde uma vez (está viva) e então o fd morre em silêncio.
    fake.feed('<Idle|MPos:0.000,0.000,0.000|FS:0,0>\n');
    await vi.advanceTimersByTimeAsync(400);

    expect(client.isConnected()).toBe(false);
    expect(conns.at(-1)).toBe('disconnected');
    const last = errors.at(-1)!;
    expect(last.message).toMatch(/parou de responder/i);
    expect(last.kind).toBe('error');
    // Sem código GRBL: não é alarme da máquina, é o enlace caído.
    expect(last.code).toBeUndefined();

    // O polling parou de bater na porta morta.
    const written = fake.written.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.written.length).toBe(written);
    expect(fake.realtime.length).toBeGreaterThan(0);
  });

  it('não declara porta morta com job **em curso** (aí o vigia é o do `ok`)', async () => {
    vi.useFakeTimers();
    const fake = new FakeTransport();
    const client = new GrblClient({
      statusPollMs: 50,
      statusSilenceMs: 200,
      stallMs: 100000,
      transportFactory: () => fake,
    });
    const errors: ErrorPayload[] = [];
    client.on('error', (err) => errors.push(err));

    await client.connect(CONNECT);
    client.startJob(['G1 X1', 'G1 X2']);
    // Trabalho em voo: o silêncio é do job (foi o vigia de `ok` que pegou o
    // stall real de 8 s na coleta).
    await vi.advanceTimersByTimeAsync(600);

    expect(client.isConnected()).toBe(true);
    expect(errors).toEqual([]);
  });

  it('vale depois do job terminar — o cenário real (§11.5/§11.8)', async () => {
    // No log: job completou (4554/4554), o operador mandou Ir para zero, veio o
    // `ALARM:1` e o controlador reiniciou. O estado do job fica `aborted`, não
    // `idle` — e é aí que a porta morreu e o app mentiu por 46 s.
    vi.useFakeTimers();
    const fake = new FakeTransport();
    const client = new GrblClient({
      statusPollMs: 50,
      statusSilenceMs: 200,
      stallMs: 100000,
      transportFactory: () => fake,
    });
    const states: string[] = [];
    const errors: ErrorPayload[] = [];
    client.on('job', (job) => states.push(job.state));
    client.on('error', (err) => errors.push(err));

    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    fake.feed('ok\n'); // job termina
    await vi.advanceTimersByTimeAsync(10);
    expect(states).toEqual(['running', 'finished']);

    // A máquina para de responder (fd morto depois do reset).
    await vi.advanceTimersByTimeAsync(400);

    expect(client.isConnected()).toBe(false);
    expect(errors.at(-1)!.message).toMatch(/parou de responder/i);
    // O job terminou *antes* da queda: nada de `aborted` inventado pelo enlace
    // (o `idle` no fim é o reset padrão de qualquer `disconnect()`).
    expect(states).toEqual(['running', 'finished', 'idle']);
    expect(states).not.toContain('aborted');
  });

  it('não manda soft reset (0x18) quando o job já terminou', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    fake.feed('ok\n');
    client.stopJob();
    expect(fake.realtime).toEqual([]);
  });

  it('alarme depois do job terminado não reabre "aborted"', async () => {
    const { fake, client } = setup();
    const states: string[] = [];
    client.on('job', (job) => states.push(job.state));
    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    fake.feed('ok\n');
    fake.feed('ALARM:1\n');
    expect(states).toEqual(['running', 'finished']);
  });
});

describe('GrblClient — vigia com segmentos longos', () => {
  const jobLines = (n: number) =>
    Array.from({ length: n }, (_, i) => `G1 X${i} F100`);
  const sentJobLines = (fake: FakeTransport) =>
    fake.written.filter((l) => l.startsWith('G1')).length;

  it('um ok atrasado depois do aviso de stall retoma o envio', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));

    client.startJob(jobLines(40), 'longo');
    await vi.advanceTimersByTimeAsync(10);
    const before = sentJobLines(fake);
    // Sem status e sem `ok`: o vigia dispara.
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors.some((m) => /não respondeu/.test(m))).toBe(true);

    // A máquina volta a confirmar: o envio precisa continuar até o fim.
    for (let i = 0; i < 40; i++) {
      fake.feed('ok\n');
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(sentJobLines(fake)).toBeGreaterThan(before);
    expect(sentJobLines(fake)).toBe(40);
    expect(jobs.at(-1)?.state).toBe('finished');
  });

  it('não acusa stall enquanto a máquina reporta Run (segmento longo)', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));

    client.startJob(jobLines(40), 'longo');
    // Planner cheio executando um trecho de vários segundos: nenhum `ok`, mas
    // o status segue chegando com `Run`.
    for (let i = 0; i < 20; i++) {
      fake.feed('<Run|MPos:1.000,0.000,0.000|FS:100,0>\n');
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(errors.some((m) => /não respondeu/.test(m))).toBe(false);

    for (let i = 0; i < 40; i++) {
      fake.feed('ok\n');
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(sentJobLines(fake)).toBe(40);
    expect(jobs.at(-1)?.state).toBe('finished');
  });

  it('ainda acusa stall com a máquina em Idle e linhas sem ok', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));

    client.startJob(jobLines(40), 'perdido');
    for (let i = 0; i < 10; i++) {
      fake.feed('<Idle|MPos:0.000,0.000,0.000|FS:0,0>\n');
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(errors.some((m) => /não respondeu/.test(m))).toBe(true);
  });
});

describe('GrblClient — vigia depois de reconectar', () => {
  it('status Run da conexão anterior não mascara um stall', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    fake.feed('<Run|MPos:1.000,0.000,0.000|FS:100,0>\n');
    await client.disconnect();
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));

    client.startJob(['G1 X1 F100', 'G1 X2'], 'reconexao');
    await vi.advanceTimersByTimeAsync(600);
    expect(errors.some((m) => /não respondeu/.test(m))).toBe(true);
  });
});

describe('GrblClient — recuperação depois de stall e de reset da máquina', () => {
  const WELCOME = "\r\nGrbl 1.1h ['$' for help]\r\n";

  it('Parar depois de um stall libera o envio de comandos', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    client.startJob(['G1 X1 F100', 'G1 X2'], 'travado');
    await vi.advanceTimersByTimeAsync(600); // vigia dispara
    client.stopJob();
    client.unlock();
    // Máquina muda: a parada controlada reseta no tempo-limite e libera o $X.
    await vi.advanceTimersByTimeAsync(3100);
    expect(fake.written).toContain('$X');
  });

  it('Reset depois de um stall libera o envio de comandos', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup({ stallMs: 500 });
    await client.connect(CONNECT);
    client.sendLine('G0 X10');
    await vi.advanceTimersByTimeAsync(600); // vigia dispara
    client.softReset();
    client.unlock();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.written).toContain('$X');
  });

  it('reset da máquina (banner) no meio do job aborta o job e destrava o envio', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));

    client.startJob(['G1 X1 F100', 'G1 X2', 'G1 X3'], 'reset');
    fake.feed(WELCOME);
    expect(jobs.at(-1)?.state).toBe('aborted');
    expect(errors.some((m) => /reiniciou/.test(m))).toBe(true);

    client.unlock();
    expect(fake.written).toContain('$X');
  });

  it('reset da máquina com consulta em voo reenvia a consulta', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const promise = client.query('$I');
    expect(fake.written.filter((l) => l === '$I')).toHaveLength(1);

    // O reset (ex.: DTR ao abrir a porta) engole o `$I`: ele vai de novo.
    fake.feed(WELCOME);
    expect(fake.written.filter((l) => l === '$I')).toHaveLength(2);

    fake.feed('[VER:1.1h.20190825:]\nok\n');
    await expect(promise).resolves.toEqual(['[VER:1.1h.20190825:]']);
  });

  it('banner sem nada em voo e sem job não gera erro', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    fake.feed(WELCOME);
    expect(errors).toEqual([]);
    expect(jobs).toEqual([]);
  });
});

describe('GrblClient — linhas limpas antes do envio', () => {
  it('não envia comentários nem bytes de tempo real no job', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    const progress: Array<{ sent: number; total: number }> = [];
    client.on('progress', (p) => progress.push(p));

    client.startJob(
      [
        '; GRBL Studio — desenho vetorial',
        'G1 X1 F100 ; ir!',
        '; abas 4 × 2 mm (retenção)',
        'G1 X2',
      ],
      'comentarios',
    );
    expect(fake.written).toEqual(['G1 X1 F100', 'G1 X2']);
    for (const line of fake.written) {
      expect(/^[\x20-\x7e]*$/.test(line)).toBe(true);
    }
    fake.feed('ok\nok\n');
    expect(jobs.at(-1)?.state).toBe('finished');
    // O progresso segue as linhas do arquivo (o preview depende disso).
    expect(progress.at(-1)).toMatchObject({ sent: 4, total: 4 });
  });

  it('comentário longo não aborta o job por estourar o buffer', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    client.startJob([`G1 X1 ; ${'x'.repeat(200)}`, 'G1 X2'], 'longo');
    expect(fake.written).toEqual(['G1 X1', 'G1 X2']);
    fake.feed('ok\nok\n');
    expect(jobs.at(-1)?.state).toBe('finished');
  });

  it('limpa comandos avulsos do console', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.sendLine('G0 X10 ; pronto!');
    expect(fake.written).toEqual(['G0 X10']);
  });

  it('?, ! e ~ sozinhos no console vão como tempo real (byte único)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.sendLine('?');
    client.sendLine('!');
    client.sendLine('~');
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.written).toEqual([]);
    expect(fake.realtime).toEqual([0x3f, 0x21, 0x7e]);
  });
});

describe('GrblClient — parada controlada (Feed Hold antes do reset)', () => {
  // Soft reset com a máquina em movimento = ALARM:3 e posição perdida (exige
  // $X/$H). Com Feed Hold primeiro, o GRBL desacelera até `Hold:0` e o reset
  // seguinte preserva a posição e não dispara alarme.
  it('Parar segura, espera Hold:0 e só então reseta', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    client.startJob(['G1 X1 F100', 'G1 X2', 'G1 X3'], 'parar');
    fake.feed('<Run|MPos:0.500,0.000,0.000|FS:100,0>\n');

    client.stopJob();
    expect(jobs.at(-1)?.state).toBe('aborted');
    // Hold + pedido de status imediato; reset ainda não.
    expect(fake.realtime).toEqual([0x21, 0x3f]);

    fake.feed('<Hold:1|MPos:0.700,0.000,0.000|FS:40,0>\n'); // desacelerando
    expect(fake.realtime).not.toContain(0x18);

    fake.feed('<Hold:0|MPos:0.750,0.000,0.000|FS:0,0>\n'); // parada completa
    expect(fake.realtime).toEqual([0x21, 0x3f, 0x18]);
  });

  it('máquina já parada (Idle) reseta no primeiro status', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    client.stopJob();
    fake.feed('<Idle|MPos:0.000,0.000,0.000>\n');
    expect(fake.realtime).toEqual([0x21, 0x3f, 0x18]);
  });

  it('sem resposta, reseta depois do tempo-limite', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    client.stopJob();
    expect(fake.realtime).not.toContain(0x18);
    await vi.advanceTimersByTimeAsync(3100);
    expect(fake.realtime).toEqual([0x21, 0x3f, 0x18]);
  });

  it('nada sai para a máquina enquanto ela desacelera', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1', 'G1 X2']);
    client.stopJob();
    client.unlock();
    expect(fake.written).toEqual(['G1 X1', 'G1 X2']);
    fake.feed('<Hold:0|MPos:0.000,0.000,0.000>\n');
    fake.feed("Grbl 1.1h ['$' for help]\n");
    expect(fake.written.at(-1)).toBe('$X');
  });

  it('Reset durante a espera reseta na hora (uma vez só)', async () => {
    vi.useFakeTimers();
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.startJob(['G1 X1']);
    client.stopJob();
    client.softReset();
    expect(fake.realtime).toEqual([0x21, 0x3f, 0x18]);
    await vi.advanceTimersByTimeAsync(3100);
    fake.feed('<Hold:0|MPos:0.000,0.000,0.000>\n');
    expect(fake.realtime.filter((b) => b === 0x18)).toHaveLength(1);
  });

  it('error: numa linha do job para a máquina (não grava o que já estava em voo)', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    client.startJob(['G1 X1 F100', 'G1 X2', 'G1 X3'], 'erro');
    expect(fake.written).toHaveLength(3);
    fake.feed('error:20\n');
    expect(jobs.at(-1)?.state).toBe('aborted');
    expect(fake.realtime).toEqual([0x21, 0x3f]);
    fake.feed('<Hold:0|MPos:0.000,0.000,0.000>\n');
    expect(fake.realtime).toEqual([0x21, 0x3f, 0x18]);
  });

  it('error: de comando avulso não para a máquina', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    client.sendLine('G0 X1');
    fake.feed('error:20\n');
    expect(fake.realtime).toEqual([]);
  });
});

describe('GrblClient — porta cai no meio do job', () => {
  it('aborta o job, limpa o envio e para de escrever na porta morta', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    const errors: string[] = [];
    client.on('error', (e: { message: string }) => errors.push(e.message));

    client.startJob(['G1 X1', 'G1 X2', 'G1 X3'], 'cabo');
    fake.emit('close', new Error('unplugged'));

    expect(client.isConnected()).toBe(false);
    expect(jobs.at(-1)?.state).toBe('aborted');
    expect(jobs.at(-1)?.error).toMatch(/conexão/i);
    expect(errors.some((m) => /unplugged/.test(m))).toBe(true);

    // Nada mais vai para o transporte morto.
    client.sendLine('$X');
    client.stopJob();
    client.softReset();
    expect(fake.written).toEqual(['G1 X1', 'G1 X2', 'G1 X3']);
    expect(fake.realtime).toEqual([]);
  });

  it('consulta pendente falha na hora quando a porta cai', async () => {
    const { fake, client } = setup();
    await client.connect(CONNECT);
    const pending = client.query('$$');
    fake.emit('close');
    await expect(pending).rejects.toThrow();
  });

  it('reconecta limpo depois da queda', async () => {
    let fake2: FakeTransport | null = null;
    const first = new FakeTransport();
    const c = new GrblClient({
      statusPollMs: 100000,
      stallMs: 100000,
      transportFactory: () => {
        if (!fake2) {
          fake2 = new FakeTransport();
          return first;
        }
        return fake2;
      },
    });
    await c.connect(CONNECT);
    c.startJob(['G1 X1', 'G1 X2'], 'antes');
    first.emit('close');
    await c.connect(CONNECT);
    expect(c.isConnected()).toBe(true);
    c.startJob(['G1 X9'], 'depois');
    expect(fake2!.written).toEqual(['G1 X9']);
    // O `close` atrasado do transporte antigo não derruba a conexão nova.
    first.emit('close');
    expect(c.isConnected()).toBe(true);
  });

  it('desconectar com job em curso termina em "aborted", não "idle"', async () => {
    const { client } = setup();
    await client.connect(CONNECT);
    const jobs: JobInfo[] = [];
    client.on('job', (j) => jobs.push(j));
    client.startJob(['G1 X1', 'G1 X2'], 'sair');
    await client.disconnect();
    expect(jobs.at(-1)?.state).toBe('aborted');
  });
});

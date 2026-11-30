import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '../src/generated/prisma/client';
import * as bcrypt from 'bcryptjs';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { EventsService } from '../src/events/events.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { createPrismaMock } from './helpers/prisma-mock';

// Testes de ponta a ponta (HTTP): sobem o AppModule inteiro com a mesma configuração de produção
// (ValidationPipe, sem prefixo (o servidor retira /condominio/morador), guards, Swagger), trocando só o banco e o RabbitMQ por mocks.
describe('MS Moradores (e2e)', () => {
  let app: INestApplication;
  let prisma: any;
  let events: { publish: jest.Mock };
  let jwt: JwtService;
  let usuarios: Map<number, any>;

  const SINDICO = 1;
  const MORADOR = 2;

  const tokenDe = (usuarioId: number, perfil: 'SINDICO' | 'MORADOR') =>
    jwt.sign({ sub: usuarioId, usuarioId, moradorId: null, usuarioPerfil: perfil });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    prisma = createPrismaMock();
    events = { publish: jest.fn() };

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(EventsService)
      .useValue(events)
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    jwt = app.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // "tabela" de usuários em memória: login e validação do token consultam o mesmo lugar
    usuarios = new Map<number, any>([
      [SINDICO, { usuarioId: SINDICO, usuarioLogin: 'admin', usuarioPerfil: 'SINDICO', usuarioStatus: 1,
        usuarioSenhaHash: bcrypt.hashSync('Admin@12345', 4) }],
      [MORADOR, { usuarioId: MORADOR, usuarioLogin: 'ana', usuarioPerfil: 'MORADOR', usuarioStatus: 1,
        usuarioSenhaHash: bcrypt.hashSync('senha1234', 4) }],
    ]);
    prisma.usuario.findUnique.mockImplementation(async ({ where }: any) =>
      where.usuarioId !== undefined
        ? (usuarios.get(where.usuarioId) ?? null)
        : ([...usuarios.values()].find((u) => u.usuarioLogin === where.usuarioLogin) ?? null),
    );
    prisma.usuario.update.mockResolvedValue({});
    prisma.moradorImovel.findFirst.mockResolvedValue(null);
  });

  describe('caminho base', () => {
    it('atende na raiz (o servidor da faculdade retira /condominio/morador antes de repassar)', async () => {
      await request(app.getHttpServer()).get('/health').expect(200);
    });

    it('não repete o prefixo: /condominio/morador/health não existe na API', async () => {
      await request(app.getHttpServer()).get('/condominio/morador/health').expect(404);
    });
  });

  describe('autenticação', () => {
    it('rota protegida sem token → 401', async () => {
      await request(app.getHttpServer()).get('/morador').expect(401);
    });

    it('token malformado → 401', async () => {
      await request(app.getHttpServer()).get('/morador').set(bearer('lixo')).expect(401);
    });

    it('login correto devolve accessToken e dados do usuário', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ usuarioLogin: 'admin', senha: 'Admin@12345' })
        .expect(201);

      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.usuario).toMatchObject({ usuarioLogin: 'admin', usuarioPerfil: 'SINDICO' });
      expect(res.body.usuario).not.toHaveProperty('usuarioSenhaHash');
    });

    it('o token do login funciona em /auth/me', async () => {
      const login = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ usuarioLogin: 'admin', senha: 'Admin@12345' });

      const me = await request(app.getHttpServer())
        .get('/auth/me')
        .set(bearer(login.body.accessToken))
        .expect(200);

      expect(me.body).toMatchObject({ usuarioId: SINDICO, usuarioPerfil: 'SINDICO' });
    });

    it('senha errada → 401', async () => {
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ usuarioLogin: 'admin', senha: 'errada' })
        .expect(401);
    });

    it('corpo do login incompleto → 400', async () => {
      await request(app.getHttpServer()).post('/auth/login').send({ usuarioLogin: 'admin' }).expect(400);
    });
  });

  describe('desativação de usuário bloqueia tokens já emitidos', () => {
    it('token válido deixa de funcionar assim que usuario_status vira 0', async () => {
      const token = tokenDe(SINDICO, 'SINDICO');
      await request(app.getHttpServer()).get('/auth/me').set(bearer(token)).expect(200);

      usuarios.get(SINDICO).usuarioStatus = 0; // o síndico revoga o acesso

      await request(app.getHttpServer()).get('/auth/me').set(bearer(token)).expect(401);
      await request(app.getHttpServer()).get('/morador').set(bearer(token)).expect(401);
    });

    it('usuário apagado do banco também perde o acesso', async () => {
      const token = tokenDe(MORADOR, 'MORADOR');
      usuarios.delete(MORADOR);

      await request(app.getHttpServer()).get('/auth/me').set(bearer(token)).expect(401);
    });

    it('usuário desativado não consegue mais fazer login', async () => {
      usuarios.get(MORADOR).usuarioStatus = 0;

      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ usuarioLogin: 'ana', senha: 'senha1234' })
        .expect(401);
    });

    it('rebaixar um SINDICO tem efeito imediato (o perfil vem do banco)', async () => {
      const token = tokenDe(SINDICO, 'SINDICO'); // token ainda diz SINDICO
      usuarios.get(SINDICO).usuarioPerfil = 'MORADOR';

      await request(app.getHttpServer())
        .post('/morador')
        .set(bearer(token))
        .send({ moradorNome: 'Ana', moradorCpf: '52998224725' })
        .expect(403);
    });
  });

  describe('refresh token', () => {
    // "tabela" refresh_token em memória (create / findUnique / updateMany), igual ao comportamento do banco
    let tokens: any[];
    const http = () => request(app.getHttpServer());
    const login = (usuarioLogin = 'ana', senha = 'senha1234') => http().post('/auth/login').send({ usuarioLogin, senha });

    beforeEach(() => {
      tokens = [];
      prisma.refreshToken.create.mockImplementation(async ({ data }: any) => {
        const r = { refreshTokenId: tokens.length + 1, refreshTokenRevogadoEm: null, ...data };
        tokens.push(r);
        return r;
      });
      prisma.refreshToken.findUnique.mockImplementation(async ({ where }: any) => {
        const r = tokens.find((t) => t.refreshTokenHash === where.refreshTokenHash);
        return r ? { ...r, usuario: usuarios.get(r.usuarioId) ?? null } : null;
      });
      prisma.refreshToken.updateMany.mockImplementation(async ({ where, data }: any) => {
        let count = 0;
        for (const t of tokens) {
          const bate =
            (where.refreshTokenId === undefined || t.refreshTokenId === where.refreshTokenId) &&
            (where.refreshTokenFamilia === undefined || t.refreshTokenFamilia === where.refreshTokenFamilia) &&
            (where.usuarioId === undefined || t.usuarioId === where.usuarioId) &&
            (where.refreshTokenRevogadoEm !== null || t.refreshTokenRevogadoEm === null);
          if (bate) { Object.assign(t, data); count++; }
        }
        return { count };
      });
    });

    it('o login devolve refreshToken, tempos de validade e guarda só o hash', async () => {
      const res = await login().expect(201);

      expect(res.body.refreshToken).toEqual(expect.any(String));
      expect(res.body.expiresIn).toBe(3600); // JWT_EXPIRES_IN=1h nos testes
      expect(res.body.refreshExpiresIn).toBe(7 * 86400);
      expect(tokens).toHaveLength(1);
      expect(tokens[0].refreshTokenHash).toHaveLength(64);
      expect(JSON.stringify(tokens)).not.toContain(res.body.refreshToken);
    });

    it('POST /auth/refresh é público e devolve um par novo que funciona', async () => {
      const { body } = await login();

      const res = await http().post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);

      expect(res.body.refreshToken).not.toBe(body.refreshToken);
      expect(res.body.usuario).toMatchObject({ usuarioLogin: 'ana', usuarioPerfil: 'MORADOR' });
      await http().get('/auth/me').set(bearer(res.body.accessToken)).expect(200);
    });

    it('funciona com o access token já vencido (a rota não exige Authorization)', async () => {
      const { body } = await login();
      const vencido = jwt.sign({ sub: MORADOR, usuarioId: MORADOR }, { expiresIn: -10 });
      await http().get('/auth/me').set(bearer(vencido)).expect(401);

      await http().post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);
    });

    it('cada refresh token vale uma vez; reusar o antigo derruba a sessão inteira', async () => {
      const { body: a } = await login();
      const { body: b } = await http().post('/auth/refresh').send({ refreshToken: a.refreshToken }).expect(200);

      await http().post('/auth/refresh').send({ refreshToken: a.refreshToken }).expect(401); // reuso do antigo
      await http().post('/auth/refresh').send({ refreshToken: b.refreshToken }).expect(401); // o novo caiu junto
    });

    it('sessões em aparelhos diferentes são independentes', async () => {
      const { body: celular } = await login();
      const { body: pc } = await login();

      await http().post('/auth/logout').send({ refreshToken: celular.refreshToken }).expect(204);

      await http().post('/auth/refresh').send({ refreshToken: celular.refreshToken }).expect(401);
      await http().post('/auth/refresh').send({ refreshToken: pc.refreshToken }).expect(200);
    });

    it('logout invalida o refresh token; sair de novo ou com token desconhecido não dá erro', async () => {
      const { body } = await login();

      await http().post('/auth/logout').send({ refreshToken: body.refreshToken }).expect(204);
      await http().post('/auth/logout').send({ refreshToken: body.refreshToken }).expect(204);
      await http().post('/auth/logout').send({ refreshToken: 'nunca-existiu' }).expect(204);
      await http().post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401);
    });

    it('token desconhecido → 401', async () => {
      await http().post('/auth/refresh').send({ refreshToken: 'lixo' }).expect(401);
    });

    it('corpo inválido → 400', async () => {
      await http().post('/auth/refresh').send({}).expect(400);
      await http().post('/auth/refresh').send({ refreshToken: '' }).expect(400);
      await http().post('/auth/refresh').send({ refreshToken: 'x'.repeat(201) }).expect(400);
      await http().post('/auth/logout').send({}).expect(400);
    });

    it('conta desativada não consegue renovar', async () => {
      const { body } = await login();
      usuarios.get(MORADOR).usuarioStatus = 0;

      await http().post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401);
    });

    it('trocar a senha da conta revoga os refresh tokens dela', async () => {
      const { body } = await login();

      await http()
        .patch(`/usuario/${MORADOR}/senha`)
        .set(bearer(tokenDe(SINDICO, 'SINDICO')))
        .send({ novaSenha: 'NovaSenha@123' })
        .expect(200);

      await http().post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(401);
    });

    it('desativar a conta (DELETE /usuario/:id) revoga os refresh tokens dela', async () => {
      const { body } = await login();
      prisma.usuario.update.mockResolvedValue({ usuarioId: MORADOR, usuarioStatus: 0 });

      await http().delete(`/usuario/${MORADOR}`).set(bearer(tokenDe(SINDICO, 'SINDICO'))).expect(200);

      expect(tokens.every((t) => t.refreshTokenRevogadoEm instanceof Date)).toBe(true);
    });

    it('a renovação relê os imóveis do morador (relação nova vale sem novo login)', async () => {
      const { body } = await login();
      prisma.moradorImovel.findMany.mockResolvedValue([{ imovelId: 5 }]);

      const res = await http().post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);

      expect((jwt.decode(res.body.accessToken) as any).imovelIds).toEqual([5]);
    });
  });

  describe('permissões por perfil', () => {
    it('SÍNDICO consegue listar moradores (GET) → 200', async () => {
      prisma.morador.findMany.mockResolvedValue([]);
      prisma.morador.count.mockResolvedValue(0);

      const res = await request(app.getHttpServer())
        .get('/morador')
        .set(bearer(tokenDe(SINDICO, 'SINDICO')))
        .expect(200);

      expect(res.body).toEqual({ data: [], total: 0, page: 1, pageSize: 20, totalPages: 0 });
    });

    it('MORADOR lê o próprio cadastro, mas não o de outro morador (LGPD)', async () => {
      const token = jwt.sign({ sub: MORADOR, usuarioId: MORADOR, moradorId: 7, usuarioPerfil: 'MORADOR' });
      prisma.morador.findUnique.mockResolvedValue({ moradorId: 7, moradorNome: 'Ana' });

      await request(app.getHttpServer())
        .get('/morador/7').set(bearer(token)).expect(200);
      await request(app.getHttpServer())
        .get('/morador/8').set(bearer(token)).expect(403);
    });

    it('MORADOR vê o imóvel sem CPF/e-mail/telefone dos moradores vinculados', async () => {
      prisma.imovel.findUnique.mockResolvedValue({
        imovelId: 3,
        bloco: { blocoId: 1 },
        moradorImoveis: [{
          moradorImovelId: 1,
          morador: { moradorId: 7, moradorNome: 'Ana', moradorCpf: '52998224725', moradorEmail: 'a@a.com', moradorTelefone: '2199' },
        }],
      });

      const comoMorador = await request(app.getHttpServer())
        .get('/imovel/3').set(bearer(tokenDe(MORADOR, 'MORADOR'))).expect(200);
      expect(comoMorador.body.moradorImoveis[0].morador).toEqual({ moradorId: 7, moradorNome: 'Ana' });

      const comoSindico = await request(app.getHttpServer())
        .get('/imovel/3').set(bearer(tokenDe(SINDICO, 'SINDICO'))).expect(200);
      expect(comoSindico.body.moradorImoveis[0].morador.moradorCpf).toBe('52998224725');
    });

    it('MORADOR lê a própria relação, mas não a de outro morador', async () => {
      const token = jwt.sign({ sub: MORADOR, usuarioId: MORADOR, moradorId: 7, usuarioPerfil: 'MORADOR' });
      prisma.moradorImovel.findUnique.mockImplementation(async ({ where }: any) => ({
        moradorImovelId: where.moradorImovelId,
        moradorId: where.moradorImovelId === 1 ? 7 : 8,
        moradorImovelDataFim: null,
      }));

      await request(app.getHttpServer())
        .get('/morador-imovel/1').set(bearer(token)).expect(200);
      await request(app.getHttpServer())
        .get('/morador-imovel/2').set(bearer(token)).expect(403);
    });

    it.each([
      ['POST', '/morador', { moradorNome: 'Ana', moradorCpf: '52998224725' }],
      ['PATCH', '/morador/1', { moradorNome: 'Ana' }],
      ['DELETE', '/morador/1', undefined],
      ['POST', '/bloco', { blocoNome: 'A' }],
      ['GET', '/usuario', undefined],
      ['GET', '/morador', undefined],
      ['GET', '/morador-imovel', undefined],
    ])('MORADOR em %s %s → 403', async (metodo, url, corpo) => {
      const req = (request(app.getHttpServer()) as any)[metodo.toLowerCase()](url).set(
        bearer(tokenDe(MORADOR, 'MORADOR')),
      );
      await (corpo ? req.send(corpo) : req).expect(403);
    });
  });

  describe('moradores (CRUD como SÍNDICO)', () => {
    const sindico = () => bearer(tokenDe(SINDICO, 'SINDICO'));

    it('POST cria o morador com status 1 e publica o evento', async () => {
      prisma.morador.create.mockResolvedValue({ moradorId: 7, moradorNome: 'Ana', moradorStatus: 1 });

      const res = await request(app.getHttpServer())
        .post('/morador')
        .set(sindico())
        .send({ moradorNome: 'Ana', moradorCpf: '52998224725', moradorEmail: 'ana@email.com' })
        .expect(201);

      expect(res.body.moradorId).toBe(7);
      expect(prisma.morador.create.mock.calls[0][0].data.moradorStatus).toBe(1);
      expect(events.publish).toHaveBeenCalledWith('morador.cadastrado', expect.objectContaining({ moradorId: 7 }));
    });

    it.each(['abcdefghijk', '11111111111', '52998224724'])('POST com CPF "%s" → 400', async (cpf) => {
      await request(app.getHttpServer())
        .post('/morador').set(sindico())
        .send({ moradorNome: 'Ana', moradorCpf: cpf }).expect(400);
    });

    it('POST com CPF inválido → 400', async () => {
      const res = await request(app.getHttpServer())
        .post('/morador')
        .set(sindico())
        .send({ moradorNome: 'Ana', moradorCpf: '123' })
        .expect(400);

      expect(JSON.stringify(res.body.message)).toContain('11 dígitos');
      expect(prisma.morador.create).not.toHaveBeenCalled();
    });

    it('POST com campo desconhecido → 400 (forbidNonWhitelisted)', async () => {
      await request(app.getHttpServer())
        .post('/morador')
        .set(sindico())
        .send({ moradorNome: 'Ana', moradorCpf: '52998224725', admin: true })
        .expect(400);
    });

    it('POST com CPF repetido → 409', async () => {
      prisma.morador.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { driverAdapterError: { cause: { constraint: { index: 'uk_morador_cpf' } } } },
        }),
      );

      await request(app.getHttpServer())
        .post('/morador')
        .set(sindico())
        .send({ moradorNome: 'Ana', moradorCpf: '52998224725' })
        .expect(409);
    });

    it('PATCH parcial altera só o campo enviado (não reaplica status padrão)', async () => {
      prisma.morador.findUnique.mockResolvedValue({ moradorId: 7 });
      prisma.morador.update.mockResolvedValue({ moradorId: 7, moradorTelefone: '(21) 98888-7777' });

      await request(app.getHttpServer())
        .patch('/morador/7')
        .set(sindico())
        .send({ moradorTelefone: '(21) 98888-7777' })
        .expect(200);

      const { data } = prisma.morador.update.mock.calls[0][0];
      expect(Object.keys(data).filter((k) => data[k] !== undefined)).toEqual(['moradorTelefone']);
    });

    it('GET /morador/:id inexistente → 404', async () => {
      prisma.morador.findUnique.mockResolvedValue(null);

      await request(app.getHttpServer()).get('/morador/99').set(sindico()).expect(404);
    });

    it('GET /morador/abc (id inválido) → 400', async () => {
      await request(app.getHttpServer()).get('/morador/abc').set(sindico()).expect(400);
    });

    it('DELETE faz exclusão lógica (status 0)', async () => {
      prisma.morador.findUnique.mockResolvedValue({ moradorId: 7 });
      prisma.morador.update.mockResolvedValue({ moradorId: 7, moradorStatus: 0 });

      const res = await request(app.getHttpServer()).delete('/morador/7').set(sindico()).expect(200);

      expect(res.body.moradorStatus).toBe(0);
      expect(prisma.morador.update).toHaveBeenCalledWith({
        where: { moradorId: 7 },
        data: { moradorStatus: 0 },
      });
    });
  });

  describe('filtros de query inválidos → 400 (nunca 500)', () => {
    it.each([
      '/morador?status=abc',
      '/morador?page=abc',
      '/imovel?tipo=abc',
      '/imovel?blocoId=x',
      '/usuario?perfil=abc',
      '/bloco?pageSize=x',
      '/morador-imovel?tipoRelacao=abc',
      '/morador-imovel?moradorId=x',
    ])('GET %s', async (url) => {
      await request(app.getHttpServer())
        .get(url).set(bearer(tokenDe(SINDICO, 'SINDICO'))).expect(400);
    });
  });

  describe('relação morador × imóvel', () => {
    it('lista com o estado derivado em cada item', async () => {
      prisma.moradorImovel.findMany.mockResolvedValue([
        {
          moradorImovelId: 1,
          moradorImovelDataInicio: new Date('2021-03-12'),
          moradorImovelDataFim: null,
        },
        {
          moradorImovelId: 2,
          moradorImovelDataInicio: new Date('2020-01-01'),
          moradorImovelDataFim: new Date('2021-01-01'),
        },
      ]);
      prisma.moradorImovel.count.mockResolvedValue(2);

      const res = await request(app.getHttpServer())
        .get('/morador-imovel?tipoRelacao=PROPRIETARIO')
        .set(bearer(tokenDe(SINDICO, 'SINDICO')))
        .expect(200);

      expect(res.body.data.map((v: any) => v.estado)).toEqual(['ATIVO', 'ENCERRADO']);
      expect(prisma.moradorImovel.findMany.mock.calls[0][0].where).toMatchObject({
        moradorImovelTipoRelacao: 'PROPRIETARIO',
      });
    });
  });

  describe('health check', () => {
    it('GET /health é público e responde Healthy quando o banco responde', async () => {
      const res = await request(app.getHttpServer()).get('/health').expect(200);
      expect(res.body).toEqual({ status: 'Healthy', checks: { api: 'up', database: 'up' } });
    });

    it('responde 503 Unhealthy quando o banco não responde', async () => {
      prisma.$queryRaw.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const res = await request(app.getHttpServer()).get('/health').expect(503);
      expect(res.body).toEqual({ status: 'Unhealthy', checks: { api: 'up', database: 'down' } });
    });
  });

  describe('política de senha das contas', () => {
    const base = '/usuario';
    const sindico = () => bearer(tokenDe(SINDICO, 'SINDICO'));

    it.each([
      ['curta demais', 'Ab1!', 'entre 8 e 16'],
      ['sem maiúscula', 'senha@1234', 'maiúscula'],
      ['sem número', 'Senha@abcd', 'número'],
      ['sem caractere especial', 'Senha12345', 'especial'],
      ['longa demais', 'Aa1!aaaaaaaaaaaaa', 'entre 8 e 16'],
    ])('POST /usuario recusa senha %s → 400 dizendo o que falta', async (_nome, senha, trecho) => {
      const res = await request(app.getHttpServer())
        .post(base).set(sindico()).send({ usuarioLogin: 'novo', senha, usuarioPerfil: 'MORADOR' }).expect(400);
      expect(JSON.stringify(res.body.message)).toContain(trecho);
      expect(prisma.usuario.create).not.toHaveBeenCalled();
    });

    it('PATCH /usuario/:id/senha recusa senha fraca → 400', async () => {
      const res = await request(app.getHttpServer())
        .patch(`${base}/${MORADOR}/senha`).set(sindico()).send({ novaSenha: 'senhafraca' }).expect(400);
      expect(JSON.stringify(res.body.message)).toContain('maiúscula');
    });

    it('POST /usuario aceita senha dentro da política', async () => {
      prisma.usuario.create.mockResolvedValue({ usuarioId: 9, usuarioLogin: 'novo', usuarioPerfil: 'MORADOR', usuarioStatus: 1 });
      await request(app.getHttpServer())
        .post(base).set(sindico()).send({ usuarioLogin: 'novo', senha: 'Senha@1234', usuarioPerfil: 'MORADOR' }).expect(201);
      expect(prisma.usuario.create).toHaveBeenCalledTimes(1);
    });

    it('o login continua aceitando contas antigas com senha que não segue a política', async () => {
      await request(app.getHttpServer())
        .post('/auth/login').send({ usuarioLogin: 'ana', senha: 'senha1234' }).expect(201);
    });
  });

  describe('Swagger', () => {
    it('serve a UI e o JSON com as 32 operações', async () => {
      await request(app.getHttpServer()).get('/docs').expect(200);

      const res = await request(app.getHttpServer()).get('/docs-json').expect(200);
      const ops = Object.values(res.body.paths).reduce(
        (soma: number, rota: any) => soma + Object.keys(rota).length,
        0,
      );
      expect(ops).toBe(32);
      expect(res.body.components.securitySchemes.JWT).toBeDefined();
      // a própria página explica quando ela fica disponível
      expect(res.body.info.description).toContain('SWAGGER_ENABLED=true');
    });
  });
});

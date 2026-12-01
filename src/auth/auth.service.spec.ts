import { Logger, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { createPrismaMock } from '../../test/helpers/prisma-mock';
import { AuthService, diasDoRefresh, hashDoRefresh, segundosDe } from './auth.service';

describe('AuthService.login', () => {
  let prisma: any;
  let jwt: any;
  let service: AuthService;
  let usuario: any;

  beforeEach(() => {
    prisma = createPrismaMock();
    jwt = { signAsync: jest.fn().mockResolvedValue('token-assinado') };
    service = new AuthService(prisma, jwt);
    usuario = {
      usuarioId: 42,
      usuarioLogin: 'ana',
      usuarioSenhaHash: bcrypt.hashSync('senha1234', 4),
      usuarioPerfil: 'MORADOR',
      usuarioStatus: 1,
    };
  });

  it('autentica, resolve o moradorId pelo vínculo e assina o token', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuario);
    prisma.moradorImovel.findFirst.mockResolvedValue({ moradorId: 7 });

    const res = await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

    expect(res.accessToken).toBe('token-assinado');
    expect(res.usuario).toEqual({
      usuarioId: 42,
      usuarioLogin: 'ana',
      usuarioPerfil: 'MORADOR',
      moradorId: 7,
    });
    expect(jwt.signAsync).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 42, usuarioId: 42, moradorId: 7, usuarioPerfil: 'MORADOR' }),
    );
    expect(prisma.usuario.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { usuarioId: 42 } }),
    );
  });

  it('coloca no token os imóveis das relações ainda vigentes (sem repetir)', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuario);
    prisma.moradorImovel.findFirst.mockResolvedValue({ moradorId: 7 });
    prisma.moradorImovel.findMany.mockResolvedValue([{ imovelId: 3 }, { imovelId: 4 }, { imovelId: 3 }]);

    await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

    expect(jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ imovelIds: [3, 4] }));
    const { where } = prisma.moradorImovel.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ usuarioId: 42, moradorImovelStatus: 1 });
    expect(where.OR).toEqual([{ moradorImovelDataFim: null }, { moradorImovelDataFim: { gt: expect.any(Date) } }]);
  });

  it('síndico não consulta imóveis e leva lista vazia', async () => {
    prisma.usuario.findUnique.mockResolvedValue({ ...usuario, usuarioPerfil: 'SINDICO' });

    await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

    expect(prisma.moradorImovel.findMany).not.toHaveBeenCalled();
    expect(jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ imovelIds: [] }));
  });

  it('moradorId fica null quando a conta não tem vínculo', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuario);
    prisma.moradorImovel.findFirst.mockResolvedValue(null);

    const res = await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

    expect(res.usuario.moradorId).toBeNull();
  });

  it('rejeita senha errada', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuario);

    await expect(service.login({ usuarioLogin: 'ana', senha: 'errada123' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(jwt.signAsync).not.toHaveBeenCalled();
  });

  it('rejeita login inexistente', async () => {
    prisma.usuario.findUnique.mockResolvedValue(null);

    await expect(service.login({ usuarioLogin: 'x', senha: 'senha1234' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejeita usuário desativado, mesmo com a senha certa', async () => {
    prisma.usuario.findUnique.mockResolvedValue({ ...usuario, usuarioStatus: 0 });

    await expect(service.login({ usuarioLogin: 'ana', senha: 'senha1234' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
  describe('logs de login (quem, o quê, de onde — nunca a senha)', () => {
    let log: jest.SpyInstance;
    let warn: jest.SpyInstance;

    beforeEach(() => {
      log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => jest.restoreAllMocks());

    it('registra o login realizado com usuário, perfil e IP', async () => {
      prisma.usuario.findUnique.mockResolvedValue(usuario);
      prisma.moradorImovel.findFirst.mockResolvedValue({ moradorId: 7 });

      await service.login({ usuarioLogin: 'ana', senha: 'senha1234' }, '192.168.0.12');

      expect(log).toHaveBeenCalledWith('Login realizado | usuario=ana | id=42 | perfil=MORADOR | ip=192.168.0.12');
    });

    it('registra a falha por senha incorreta, sem gravar a senha digitada', async () => {
      prisma.usuario.findUnique.mockResolvedValue(usuario);

      await expect(service.login({ usuarioLogin: 'ana', senha: 'SenhaErrada@1' }, '10.0.0.7')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      const linha = warn.mock.calls[0][0] as string;
      expect(linha).toBe('Falha de login | usuario=ana | motivo=senha incorreta | ip=10.0.0.7');
      expect(linha).not.toContain('SenhaErrada');
    });

    it('registra a falha de usuário inexistente e não deixa o login forjar linhas de log', async () => {
      prisma.usuario.findUnique.mockResolvedValue(null);

      await expect(service.login({ usuarioLogin: 'x\nLogin realizado | usuario=admin', senha: 'qualquer1!' })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      const linha = warn.mock.calls[0][0] as string;
      expect(linha).not.toContain('\n');
      expect(linha).toContain('motivo=usuário inexistente ou inativo');
      expect(linha).toContain('ip=-');
    });
  });
});

describe('AuthService — refresh token', () => {
  let prisma: any;
  let jwt: any;
  let service: AuthService;
  const usuario = { usuarioId: 42, usuarioLogin: 'ana', usuarioPerfil: 'MORADOR', usuarioStatus: 1 };
  const ativo = (extra: any = {}) => ({
    refreshTokenId: 9,
    usuarioId: 42,
    refreshTokenFamilia: 'familia-1',
    refreshTokenExpiraEm: new Date(Date.now() + 3600_000),
    refreshTokenRevogadoEm: null,
    usuario,
    ...extra,
  });

  beforeEach(() => {
    prisma = createPrismaMock();
    jwt = { signAsync: jest.fn().mockResolvedValue('access-novo') };
    service = new AuthService(prisma, jwt);
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('login', () => {
    it('devolve refresh token e guarda só o hash dele, numa família nova', async () => {
      prisma.usuario.findUnique.mockResolvedValue({ ...usuario, usuarioSenhaHash: bcrypt.hashSync('senha1234', 4) });

      const res = await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

      expect(res.refreshToken).toMatch(/^[A-Za-z0-9_-]{60,}$/);
      expect(res.refreshExpiresIn).toBe(7 * 86400);
      expect(res.expiresIn).toBe(segundosDe(process.env.JWT_EXPIRES_IN));
      const { data } = prisma.refreshToken.create.mock.calls[0][0];
      expect(data.refreshTokenHash).toBe(hashDoRefresh(res.refreshToken!));
      expect(data.refreshTokenHash).not.toContain(res.refreshToken!);
      expect(data.refreshTokenFamilia).toMatch(/^[0-9a-f-]{36}$/);
      expect(data.usuarioId).toBe(42);
      expect(data.refreshTokenExpiraEm.getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    });

    it('se a tabela refresh_token ainda não existe, o login funciona sem refresh token e o erro vai para o log', async () => {
      const erro = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      prisma.usuario.findUnique.mockResolvedValue({ ...usuario, usuarioSenhaHash: bcrypt.hashSync('senha1234', 4) });
      prisma.refreshToken.create.mockRejectedValue(new Error("Table 'refresh_token' doesn't exist"));

      const res: any = await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

      expect(res.accessToken).toBe('access-novo');
      expect(res.refreshToken).toBeUndefined();
      expect(res.refreshExpiresIn).toBeUndefined();
      expect(erro).toHaveBeenCalledWith(expect.stringContaining('prisma/migrations/20261130000000_refresh_token/migration.sql'));
    });

    it('dois logins geram refresh tokens e famílias diferentes', async () => {
      prisma.usuario.findUnique.mockResolvedValue({ ...usuario, usuarioSenhaHash: bcrypt.hashSync('senha1234', 4) });

      const a = await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });
      const b = await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

      expect(a.refreshToken).not.toBe(b.refreshToken);
      const fam = prisma.refreshToken.create.mock.calls.map((c: any) => c[0].data.refreshTokenFamilia);
      expect(fam[0]).not.toBe(fam[1]);
    });

    it('apaga os refresh tokens vencidos da própria conta', async () => {
      prisma.usuario.findUnique.mockResolvedValue({ ...usuario, usuarioSenhaHash: bcrypt.hashSync('senha1234', 4) });

      await service.login({ usuarioLogin: 'ana', senha: 'senha1234' });

      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { usuarioId: 42, refreshTokenExpiraEm: { lt: expect.any(Date) } },
      });
    });
  });

  describe('refresh', () => {
    it('troca o token por um par novo na mesma família e revoga o usado', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo());
      prisma.moradorImovel.findFirst.mockResolvedValue({ moradorId: 7 });

      const res = await service.refresh('token-velho');

      expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { refreshTokenHash: hashDoRefresh('token-velho') } }),
      );
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { refreshTokenId: 9, refreshTokenRevogadoEm: null },
        data: { refreshTokenRevogadoEm: expect.any(Date) },
      });
      const { data } = prisma.refreshToken.create.mock.calls[0][0];
      expect(data.refreshTokenFamilia).toBe('familia-1');
      expect(data.refreshTokenHash).toBe(hashDoRefresh(res.refreshToken!));
      expect(res.refreshToken).not.toBe('token-velho');
      expect(res.accessToken).toBe('access-novo');
      expect(res.usuario).toEqual({ usuarioId: 42, usuarioLogin: 'ana', usuarioPerfil: 'MORADOR', moradorId: 7 });
    });

    it('relê os imóveis do banco: relação criada depois do login entra no token novo', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo());
      prisma.moradorImovel.findMany.mockResolvedValue([{ imovelId: 11 }]);

      await service.refresh('token-velho');

      expect(jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ imovelIds: [11] }));
    });

    it('usa o perfil atual do banco (síndico rebaixado não volta como síndico)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo({ usuario: { ...usuario, usuarioPerfil: 'MORADOR' } }));

      await service.refresh('token-velho');

      expect(jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ usuarioPerfil: 'MORADOR' }));
    });

    it('token desconhecido → 401', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.refresh('qualquer')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('token expirado → 401, sem emitir nada', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo({ refreshTokenExpiraEm: new Date(Date.now() - 1000) }));

      await expect(service.refresh('velho')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('token já usado (reuso) → 401 e revoga a família inteira', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo({ refreshTokenRevogadoEm: new Date() }));

      await expect(service.refresh('copiado')).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { refreshTokenFamilia: 'familia-1', refreshTokenRevogadoEm: null },
        data: { refreshTokenRevogadoEm: expect.any(Date) },
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('conta desativada → 401 e revoga a família', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo({ usuario: { ...usuario, usuarioStatus: 0 } }));

      await expect(service.refresh('t')).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { refreshTokenFamilia: 'familia-1', refreshTokenRevogadoEm: null } }),
      );
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('duas renovações simultâneas do mesmo token: só uma passa (a outra → 401 sem derrubar a sessão)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo());
      prisma.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.refresh('t')).rejects.toBeInstanceOf(UnauthorizedException);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(1); // não revogou a família
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('não grava o token puro no log', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.refresh('SEGREDO-DO-TOKEN', '10.0.0.1')).rejects.toBeInstanceOf(UnauthorizedException);

      expect(JSON.stringify(warn.mock.calls)).not.toContain('SEGREDO-DO-TOKEN');
    });
  });

  describe('logout', () => {
    it('revoga a família do token informado', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(ativo());

      await service.logout('t');

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { refreshTokenFamilia: 'familia-1', refreshTokenRevogadoEm: null },
        data: { refreshTokenRevogadoEm: expect.any(Date) },
      });
    });

    it('token desconhecido não é erro (sair duas vezes funciona)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.logout('nao-existe')).resolves.toBeUndefined();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });
  });

  it('revogarTodos derruba todos os refresh tokens ativos da conta', async () => {
    await service.revogarTodos(42);

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { usuarioId: 42, refreshTokenRevogadoEm: null },
      data: { refreshTokenRevogadoEm: expect.any(Date) },
    });
  });

  describe('configuração', () => {
    it('segundosDe entende 15m, 8h, 7d, segundos puros e cai em 8h se for inválido', () => {
      expect(segundosDe('15m')).toBe(900);
      expect(segundosDe('8h')).toBe(28800);
      expect(segundosDe('7d')).toBe(604800);
      expect(segundosDe('3600')).toBe(3600);
      expect(segundosDe('90s')).toBe(90);
      expect(segundosDe(undefined)).toBe(28800);
      expect(segundosDe('abc')).toBe(28800);
    });

    it('diasDoRefresh usa REFRESH_EXPIRES_DAYS e cai em 7 se faltar ou for inválido', () => {
      expect(diasDoRefresh('30')).toBe(30);
      expect(diasDoRefresh('0')).toBe(7);
      expect(diasDoRefresh('x')).toBe(7);
      expect(diasDoRefresh(undefined)).toBe(7);
    });
  });
});

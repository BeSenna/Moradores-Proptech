import { createHash, randomBytes, randomUUID } from 'crypto';
import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { textoSeguroParaLog } from '../common/logging/client-ip';

export interface JwtPayload {
  sub: number; // usuario_id
  usuarioId: number;
  moradorId: number | null;
  usuarioPerfil: 'SINDICO' | 'MORADOR';
  // Imóveis com relação ativa da conta no momento do login. O MS Financeiro usa esta lista para mostrar
  // ao morador só as cobranças do(s) imóvel(is) dele. Síndico: lista vazia (enxerga tudo pelo perfil).
  imovelIds: number[];
}

// Validade do access token (JWT_EXPIRES_IN: "15m", "8h", "7d" ou um número de segundos) em segundos,
// só para informar ao cliente em `expiresIn`. Valor inválido cai no padrão de 8h.
export function segundosDe(expr: string | undefined, padrao = 8 * 3600): number {
  const m = /^\s*(\d+)\s*([smhd]?)\s*$/i.exec(expr ?? '');
  if (!m) return padrao;
  const unidade = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase() as '' | 's' | 'm' | 'h' | 'd'];
  return Number(m[1]) * unidade;
}

// Validade do refresh token, em dias (REFRESH_EXPIRES_DAYS, padrão 7).
export function diasDoRefresh(valor: string | undefined = process.env.REFRESH_EXPIRES_DAYS): number {
  const n = Number(valor);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

// O refresh token é um texto aleatório (não é JWT). No banco fica só o hash SHA-256: quem lê a tabela não consegue usar o token.
export const hashDoRefresh = (token: string) => createHash('sha256').update(token).digest('hex');

const MENSAGEM_SESSAO = 'Sessão expirada ou inválida. Faça login novamente.';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  // `ip` serve só para o log (quem, o quê, quando e de onde). A senha NUNCA vai para o log.
  async login(dto: LoginDto, ip = '-') {
    const login = textoSeguroParaLog(dto.usuarioLogin);
    const usuario = await this.prisma.usuario.findUnique({
      where: { usuarioLogin: dto.usuarioLogin },
    });

    if (!usuario || usuario.usuarioStatus !== 1) {
      this.logger.warn(`Falha de login | usuario=${login} | motivo=usuário inexistente ou inativo | ip=${ip}`);
      throw new UnauthorizedException('Login ou senha inválidos.');
    }

    const senhaValida = await bcrypt.compare(
      dto.senha,
      usuario.usuarioSenhaHash,
    );
    if (!senhaValida) {
      this.logger.warn(`Falha de login | usuario=${login} | motivo=senha incorreta | ip=${ip}`);
      throw new UnauthorizedException('Login ou senha inválidos.');
    }

    await this.prisma.usuario.update({
      where: { usuarioId: usuario.usuarioId },
      data: { usuarioUltimoAcesso: new Date() },
    });

    this.logger.log(`Login realizado | usuario=${login} | id=${usuario.usuarioId} | perfil=${usuario.usuarioPerfil} | ip=${ip}`);

    // cada login abre uma família nova de refresh tokens
    return this.emitirSessao(usuario, randomUUID());
  }

  // Troca um refresh token válido por um par novo (access + refresh). Ao renovar, o token usado é revogado
  // ("rotação"): cada refresh token vale uma vez. Perfil, moradorId e imóveis são lidos do banco de novo, então
  // uma relação criada ou encerrada depois do login passa a valer na renovação, sem novo login.
  async refresh(refreshToken: string, ip = '-') {
    const registro = await this.prisma.refreshToken.findUnique({
      where: { refreshTokenHash: hashDoRefresh(refreshToken) },
      include: { usuario: true },
    });
    if (!registro) {
      this.logger.warn(`Refresh recusado | motivo=token desconhecido | ip=${ip}`);
      throw new UnauthorizedException(MENSAGEM_SESSAO);
    }

    // Token já usado/revogado sendo apresentado de novo: pode ter sido copiado. Derruba a sessão inteira.
    if (registro.refreshTokenRevogadoEm) {
      await this.revogarFamilia(registro.refreshTokenFamilia);
      this.logger.warn(`Refresh recusado | usuario=${registro.usuarioId} | motivo=token reutilizado (família revogada) | ip=${ip}`);
      throw new UnauthorizedException(MENSAGEM_SESSAO);
    }

    if (registro.refreshTokenExpiraEm.getTime() <= Date.now()) {
      this.logger.warn(`Refresh recusado | usuario=${registro.usuarioId} | motivo=expirado | ip=${ip}`);
      throw new UnauthorizedException(MENSAGEM_SESSAO);
    }

    if (!registro.usuario || registro.usuario.usuarioStatus !== 1) {
      await this.revogarFamilia(registro.refreshTokenFamilia);
      this.logger.warn(`Refresh recusado | usuario=${registro.usuarioId} | motivo=usuário inativo | ip=${ip}`);
      throw new UnauthorizedException(MENSAGEM_SESSAO);
    }

    // Revoga o token usado só se ele ainda estiver ativo. Se duas renovações do mesmo token chegarem juntas,
    // só uma passa (count 1); a outra recebe 401 sem derrubar a sessão (o cliente deve renovar uma vez por vez).
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { refreshTokenId: registro.refreshTokenId, refreshTokenRevogadoEm: null },
      data: { refreshTokenRevogadoEm: new Date() },
    });
    if (count === 0) {
      this.logger.warn(`Refresh recusado | usuario=${registro.usuarioId} | motivo=renovação simultânea | ip=${ip}`);
      throw new UnauthorizedException(MENSAGEM_SESSAO);
    }

    this.logger.log(`Token renovado | usuario=${registro.usuarioId} | ip=${ip}`);
    return this.emitirSessao(registro.usuario, registro.refreshTokenFamilia);
  }

  // Encerra a sessão: revoga a família do refresh token informado. Não falha se o token for desconhecido
  // ou já estiver revogado (sair duas vezes não é erro e não revela se o token existia).
  async logout(refreshToken: string, ip = '-') {
    const registro = await this.prisma.refreshToken.findUnique({
      where: { refreshTokenHash: hashDoRefresh(refreshToken) },
    });
    if (registro) {
      await this.revogarFamilia(registro.refreshTokenFamilia);
      this.logger.log(`Logout | usuario=${registro.usuarioId} | ip=${ip}`);
    }
  }

  // Revoga todos os refresh tokens ativos de um usuário (troca de senha, conta desativada).
  async revogarTodos(usuarioId: number) {
    await this.prisma.refreshToken.updateMany({
      where: { usuarioId, refreshTokenRevogadoEm: null },
      data: { refreshTokenRevogadoEm: new Date() },
    });
  }

  private async revogarFamilia(familia: string) {
    await this.prisma.refreshToken.updateMany({
      where: { refreshTokenFamilia: familia, refreshTokenRevogadoEm: null },
      data: { refreshTokenRevogadoEm: new Date() },
    });
  }

  // Monta a resposta de login/renovação: JWT de acesso (vida curta) + refresh token novo guardado como hash.
  private async emitirSessao(
    usuario: { usuarioId: number; usuarioLogin: string; usuarioPerfil: 'SINDICO' | 'MORADOR' },
    familia: string,
  ) {
    const moradorId = await this.resolverMoradorId(usuario.usuarioId);
    const imovelIds =
      usuario.usuarioPerfil === 'MORADOR' ? await this.resolverImovelIds(usuario.usuarioId) : [];

    const payload: JwtPayload = {
      sub: usuario.usuarioId,
      usuarioId: usuario.usuarioId,
      moradorId,
      usuarioPerfil: usuario.usuarioPerfil,
      imovelIds,
    };

    const refreshToken = randomBytes(48).toString('base64url');
    const refreshExpiresIn = diasDoRefresh() * 86400;
    const agora = Date.now();
    let refreshGravado = true;
    try {
      await this.prisma.refreshToken.create({
        data: {
          usuarioId: usuario.usuarioId,
          refreshTokenHash: hashDoRefresh(refreshToken),
          refreshTokenFamilia: familia,
          refreshTokenExpiraEm: new Date(agora + refreshExpiresIn * 1000),
        },
      });
      // limpeza: apaga os tokens já vencidos desta conta (a tabela não cresce para sempre)
      await this.prisma.refreshToken.deleteMany({
        where: { usuarioId: usuario.usuarioId, refreshTokenExpiraEm: { lt: new Date(agora) } },
      });
    } catch (e) {
      // Não derruba o login: se a tabela refresh_token ainda não existe no banco (o professor precisa rodar
      // prisma/migrations/20261130000000_refresh_token/migration.sql), o usuário entra normalmente, só sem refresh token, até a tabela ser criada.
      refreshGravado = false;
      this.logger.error(
        `Refresh token não gravado | usuario=${usuario.usuarioId} | a tabela refresh_token existe? (prisma/migrations/20261130000000_refresh_token/migration.sql) | erro=${textoSeguroParaLog(e instanceof Error ? e.message : String(e))}`,
      );
    }

    return {
      accessToken: await this.jwtService.signAsync(payload),
      expiresIn: segundosDe(process.env.JWT_EXPIRES_IN),
      ...(refreshGravado ? { refreshToken, refreshExpiresIn } : {}),
      usuario: {
        usuarioId: usuario.usuarioId,
        usuarioLogin: usuario.usuarioLogin,
        usuarioPerfil: usuario.usuarioPerfil,
        moradorId,
      },
    };
  }

  // Relações da conta que ainda valem: ativas e sem data de fim, ou com fim no futuro (ENCERRANDO).
  private async resolverImovelIds(usuarioId: number): Promise<number[]> {
    const hoje = new Date();
    hoje.setHours(0, 0, 0, 0);
    const relacoes = await this.prisma.moradorImovel.findMany({
      where: {
        usuarioId,
        moradorImovelStatus: 1,
        OR: [{ moradorImovelDataFim: null }, { moradorImovelDataFim: { gt: hoje } }],
      },
      select: { imovelId: true },
    });
    return [...new Set(relacoes.map((r) => r.imovelId))];
  }

  private async resolverMoradorId(usuarioId: number): Promise<number | null> {
    const vinculo = await this.prisma.moradorImovel.findFirst({
      where: { usuarioId },
      select: { moradorId: true },
    });
    return vinculo?.moradorId ?? null;
  }
}

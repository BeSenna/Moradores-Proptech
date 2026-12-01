# MS Moradores — PropTech

O **MS Moradores** é o microsserviço que cuida das **pessoas e dos imóveis** do condomínio no sistema PropTech
(Gestor de Manutenção de Condomínios — Projeto Integrador, Senac RJ). Ele faz três coisas:

1. **Cadastra** blocos, imóveis e moradores.
2. **Registra quem mora (ou é dono) de qual imóvel**: a "relação de ocupação" entre morador e imóvel.
3. **Autentica** todo o sistema: é aqui que o síndico e os moradores fazem login e recebem o token que os identifica.

Ele é um dos três microsserviços do PropTech. Os outros dois (Financeiro e Serviços) têm bancos próprios e foram
pensados para consultar este serviço por HTTP (para validar um `imovel_id` ou `morador_id`) e para ler os eventos que
ele publica no RabbitMQ. **Hoje o Moradores só publica eventos; nenhum serviço lê a fila ainda** (veja
[Eventos RabbitMQ](#eventos-rabbitmq)).

> **Microsserviço** é uma aplicação pequena, com uma responsabilidade só, que roda separada das outras.
> Aqui cada uma tem repositório, banco e deploy próprios.

---

## Sumário

- [Para começar rápido](#para-começar-rápido)
- [Conceitos que ajudam a ler este README](#conceitos-que-ajudam-a-ler-este-readme)
- [Endereços do ambiente](#endereços-do-ambiente)
- [Stack técnica](#stack-técnica)
- [Arquitetura](#arquitetura)
- [Modelo de dados](#modelo-de-dados)
- [Autenticação e autorização](#autenticação-e-autorização)
- [Estrutura de pastas](#estrutura-de-pastas)
- [Guia de instalação do zero (outra máquina)](#guia-de-instalação-do-zero-outra-máquina)
- [Deploy (Jenkins)](#deploy-jenkins)
- [Banco de dados](#banco-de-dados)
- [Variáveis de ambiente](#variáveis-de-ambiente)
- [Referência da API](#referência-da-api)
- [Eventos RabbitMQ](#eventos-rabbitmq)
- [Hardening e observabilidade](#hardening-e-observabilidade)
- [Decisões de design](#decisões-de-design)
- [Limitações conhecidas e próximos passos](#limitações-conhecidas-e-próximos-passos)
- [Acesso inicial e comandos do dia a dia](#acesso-inicial-e-comandos-do-dia-a-dia)

---

## Para começar rápido

Se você só quer ver o serviço funcionando, estes são os passos mínimos (os detalhes, e o porquê de cada um, estão no
[Guia de instalação](#guia-de-instalação-do-zero-outra-máquina)):

1. Instale **Git** e **Docker**.
2. Baixe o projeto: `git clone https://github.com/BeSenna/Moradores-Proptech.git`
3. Crie um arquivo `.env` na raiz com `DATABASE_URL`, `JWT_SECRET` e `ADMIN_SENHA` (modelo em `.env.example`).
4. Suba tudo: `docker compose up --build`
5. Confira em <http://localhost:7522/health>: deve responder `{"status":"Healthy",...}`.

O banco usado é o **MySQL do servidor da faculdade**, então é preciso estar na rede do Senac (ou na VPN).

## Conceitos que ajudam a ler este README

| Termo | O que significa aqui |
|---|---|
| **API REST** | Um servidor que responde a pedidos HTTP (`GET`, `POST`, `PATCH`, `DELETE`) com dados em JSON |
| **Gateway** | A "portaria" do sistema: recebe todas as chamadas do site, confere o token e as encaminha ao microsserviço certo |
| **Token (JWT)** | Um comprovante digital de que a pessoa fez login. Viaja em toda chamada, no cabeçalho `Authorization: Bearer <token>` |
| **Refresh token** | Um segundo comprovante, de uso único, que serve só para pedir um token novo sem digitar a senha de novo |
| **Perfil** | O papel da conta: `SINDICO` (administra tudo) ou `MORADOR` (vê só o que é dele) |
| **Guard** | O "segurança" de uma rota no NestJS: decide se a chamada pode seguir |
| **DTO** | O "formulário" que descreve e valida o corpo de uma requisição |
| **ORM / Prisma** | A biblioteca que conversa com o banco, para não escrevermos SQL à mão |
| **Soft delete** | Exclusão lógica: o registro não é apagado, só marcado como inativo (`status = 0`) |
| **Infisical** | O cofre onde ficam as senhas e chaves do projeto, fora do código |
| **RabbitMQ** | Um "mural de avisos": o serviço deixa recados (eventos) numa fila para outros lerem depois |

---

## Endereços do ambiente

| Componente | Endereço público | Endereço privado (rede do Senac) |
|---|---|---|
| Front-end (projeto separado) | <http://academico3.rj.senac.br/condominio> | <http://10.136.38.50:7520> |
| Gateway (projeto separado) | <http://academico3.rj.senac.br/condominio/gateway> | <http://10.136.38.50:7521> |
| **Microsserviço 1 — Moradores (este projeto)** | <http://academico3.rj.senac.br/condominio/morador> | <http://10.136.38.50:7522> |
| Banco de dados (MySQL 5.7) | — | `edumysql.acesso.rj.senac.br:3306` (banco `20262m_prj5_condominio_morador`) |

Cada componente é um **projeto (repositório) independente**: o front-end, o gateway e um repositório por microsserviço.
Eles só se comunicam por HTTP (front → gateway → microsserviços). O único segredo compartilhado entre os backends é o
`JWT_SECRET`, que cada um busca no próprio Infisical; este repositório não contém código do gateway nem do front.

**Sobre o prefixo `/condominio/morador`.** O servidor da faculdade **retira** esse trecho antes de repassar a requisição
ao container. Por isso a API **não usa prefixo**: ela atende na raiz (`/health`, `/auth/login`, `/bloco`...) e o endereço
público é o prefixo + a rota. Exemplo: `http://academico3.rj.senac.br/condominio/morador/health` chega na API como `/health`
(e **não** existe `/condominio/morador/condominio/morador/health`). O Swagger (a documentação interativa) fica em `/docs`
e vem desligado em produção por padrão (veja [Hardening e observabilidade](#hardening-e-observabilidade)).

> Se algum dia um proxy passar a repassar o caminho completo, defina `API_PREFIX=condominio/morador` (Infisical ou `.env`)
> e a API responde sob esse prefixo. Por padrão a variável fica vazia.

## Stack técnica

| Camada | Tecnologia | Para que serve |
|---|---|---|
| Framework | [NestJS](https://nestjs.com/) 10 | Organiza o servidor em módulos, controllers e services |
| ORM | [Prisma](https://www.prisma.io/) 7.10 (generator `prisma-client`, driver adapter `@prisma/adapter-mariadb`) | Lê e grava no banco com tipos seguros |
| Banco de dados | MySQL 5.7 (servidor da faculdade, banco `20262m_prj5_condominio_morador`) | Guarda os dados |
| Autenticação | JWT (`@nestjs/jwt` + `passport-jwt`), esquema Bearer | Identifica quem faz cada chamada |
| Hash de senha | `bcryptjs` | Guarda a senha de forma que ninguém consiga lê-la de volta |
| Validação | `class-validator` / `class-transformer` | Recusa dados malformados antes de chegarem às regras |
| Mensageria | RabbitMQ (`@nestjs/microservices`, transporte RMQ) | Publica eventos para outros serviços |
| Linguagem | TypeScript 5 | JavaScript com tipos |
| Segredos / variáveis | [Infisical](https://infisical.com/) (ambiente `dev`), com `.env` como alternativa | Mantém segredos fora do código |

## Arquitetura

O serviço segue a arquitetura em camadas padrão do NestJS. Pense num escritório: a **recepção** (controller) recebe o
pedido e confere o crachá, o **setor de regras** (service) decide se o pedido é válido, e o **arquivo** (Prisma + banco)
guarda a informação.

```
Requisição HTTP
      │
      ▼
 Controller          valida o DTO e aplica os guards (JwtAuthGuard, RolesGuard)
      │
      ▼
  Service            regras de negócio; acessa o banco via Prisma
      │
      ▼
PrismaService         client único, injetado globalmente (PrismaModule é @Global)
      │
      ▼
   MySQL              banco condominio_moradores
```

- Rotas protegidas (a maioria) exigem `Authorization: Bearer <token>`, validado pelo `JwtAuthGuard`.
- Os perfis (`SINDICO` / `MORADOR`) são checados pelo `RolesGuard`, com o decorator `@Roles(...)`.
- Depois de operações importantes, os services publicam eventos no RabbitMQ pelo `EventsService`
  (veja [Eventos RabbitMQ](#eventos-rabbitmq)).

## Modelo de dados

O banco tem seis tabelas, espelhadas 1:1 em `prisma/schema.prisma`: cinco de negócio e uma de sessão (`refresh_token`).

```
bloco (1) ──────< imovel (1) ──────< morador_imovel >────── (1) morador
                                          │
                                          │ usuario_id (FK nullable)
                                          ▼
                                       usuario ──────< refresh_token
```

| Tabela | O que representa |
|---|---|
| `bloco` | Um bloco/torre do condomínio |
| `imovel` | Uma unidade (apartamento ou cobertura), pertence a um bloco |
| `morador` | Uma pessoa cadastrada no condomínio (síndico ou morador comum) |
| `usuario` | Uma conta de acesso ao sistema (login + senha com hash + perfil) |
| `morador_imovel` | A relação de ocupação entre um morador e um imóvel (proprietário, inquilino, morador ou temporada) |
| `refresh_token` | Os refresh tokens emitidos no login (só o hash de cada um) |

**Ponto importante do modelo:** `usuario` **não tem** chave estrangeira direta para `morador`. A ligação é feita ao
contrário: `morador_imovel.usuario_id` (que pode ser nulo) aponta para `usuario`. Na prática:

- Uma conta de acesso só fica "amarrada" a uma pessoa através de pelo menos uma relação de ocupação.
- Um mesmo `usuario` pode aparecer em **mais de uma** linha de `morador_imovel` (por exemplo, quem é proprietário de dois
  imóveis), desde que todas apontem para o mesmo `morador_id`.
- Para descobrir o `morador_id` de quem acabou de logar, o `AuthService` consulta `morador_imovel WHERE usuario_id = :id`.

**Exclusão lógica.** Todas as tabelas de negócio têm uma coluna `*_status` (inteiro: `1` = ativo, `0` = inativo).
Nenhum `DELETE` da API apaga linha: todos só mudam o status para `0`, preservando o histórico.

## Autenticação e autorização

**Autenticar** é provar quem você é (login e senha). **Autorizar** é decidir o que você pode fazer (síndico ou morador).

### Fluxo de login

1. O cliente envia `POST /auth/login` com `usuarioLogin` e `senha`.
2. O `AuthService` busca o `usuario` pelo login e confere `usuario_status = 1` (conta ativa).
3. A senha enviada é comparada com `usuario_senha_hash` por `bcrypt.compare()`.
4. Se estiver correta, o serviço descobre o `moradorId` consultando `morador_imovel` pelo `usuario_id`.
5. `usuario_ultimo_acesso` é atualizado.
6. Um **JWT** é assinado com este conteúdo:

   ```json
   {
     "sub": 42,
     "usuarioId": 42,
     "moradorId": 7,
     "usuarioPerfil": "MORADOR",
     "imovelIds": [3, 5],
     "iat": 1730000000,
     "exp": 1730028800
   }
   ```

   `imovelIds` são os imóveis com vínculo ativo do morador (lista vazia para o síndico); o MS Financeiro usa essa lista
   para mostrar ao morador só as cobranças do imóvel dele. O token é fixo: se os vínculos mudarem, o morador só vê a
   mudança quando o token for renovado (`POST /auth/refresh`) ou depois de um novo login.

7. A resposta também traz um **refresh token** (veja [Refresh token](#refresh-token)). O cliente guarda os dois e passa a
   enviar o `accessToken` em `Authorization: Bearer <token>` em toda chamada protegida.

Se o login não existir, a conta estiver inativa ou a senha estiver errada, a resposta é a mesma (`401`, "Login ou senha
inválidos."), para não revelar quais logins existem.

### Refresh token

O `accessToken` (JWT) tem vida curta, para limitar o estrago caso alguém o roube. O **refresh token** resolve o
incômodo: permite renovar a sessão sem pedir a senha de novo. Uma analogia: o `accessToken` é o crachá de visitante do
dia; o refresh token é o comprovante que permite pedir um crachá novo sem passar de novo pela portaria.

| Item | Como é |
|---|---|
| Formato | texto aleatório de 64 caracteres (48 bytes), **não** é JWT |
| Onde fica | tabela `refresh_token`, só o **hash SHA-256** (quem lê o banco não consegue usar o token) |
| Validade | `REFRESH_EXPIRES_DAYS` (padrão 7 dias); o `accessToken` vale `JWT_EXPIRES_IN` (padrão `8h` no código; **`15m` no ambiente do grupo**, definido no Infisical) |
| Uso único | cada renovação revoga o token usado e entrega um novo (**rotação**) |
| Sessão | cada login abre uma "família" de tokens; cada aparelho tem a sua |

**Fluxo**

1. `POST /auth/login` → `{ accessToken, expiresIn, refreshToken, refreshExpiresIn, usuario }`.
2. Quando o `accessToken` vencer (ou o frontend receber `401`), o cliente chama `POST /auth/refresh` com
   `{ "refreshToken": "..." }` e recebe o mesmo formato do login, com **tokens novos**. Deve guardar o novo refresh
   token e descartar o antigo.
3. `POST /auth/logout` com o refresh token encerra a sessão (revoga a família). Responde `204`, mesmo se o token já
   estiver revogado ou for desconhecido.

**O que a API decide numa renovação, nesta ordem**

| Se o token enviado... | Resultado |
|---|---|
| não existe | `401` |
| já foi usado ou revogado | revoga a **família inteira** e responde `401` |
| está vencido | `401` |
| é de uma conta inativa | revoga a família e responde `401` |
| chegou junto com outra chamada igual (renovação simultânea) | só uma passa; a outra recebe `401`, sem derrubar a sessão |
| é válido | revoga o token usado e devolve um par novo |

**Regras de segurança**

- **Reuso:** um refresh token já usado que reaparece pode ter sido copiado; por isso toda a família é revogada e é
  preciso fazer login de novo.
- **Conta desativada, senha trocada:** `DELETE /usuario/:id`, `PATCH /usuario/:id` com `usuarioStatus: 0` e
  `PATCH /usuario/:id/senha` revogam todos os refresh tokens da conta. O `accessToken` já emitido de uma conta
  desativada deixa de valer na hora (veja **Guards**); depois de trocar a senha ele só vence no prazo normal.
- **Dados atualizados:** perfil, `moradorId` e `imovelIds` são lidos do banco a cada renovação, então uma relação criada
  ou encerrada passa a valer na renovação, sem novo login.
- **Renovação simultânea:** o cliente deve renovar **uma vez por vez** (por exemplo, compartilhando a mesma chamada
  entre as requisições que falharam). O frontend do projeto já faz isso.
- **Logs:** o refresh token puro nunca vai para o log.
- **Limpeza:** a cada login são apagados os tokens vencidos da própria conta.
- **Gateway:** `POST /auth/refresh` e `POST /auth/logout` precisam ser **rotas públicas** da API no gateway, junto com
  `POST /auth/login` e `GET /health`, porque o `accessToken` costuma já ter expirado quando elas são chamadas.

**Tabela no banco.** O refresh token exige a tabela `refresh_token`. No servidor da faculdade o **professor** precisa
executar `prisma/migrations/20261130000000_refresh_token/migration.sql` antes de publicar a versão que a usa (veja
[Banco de dados](#banco-de-dados)). Se a tabela não existir, o login continua funcionando, mas sem refresh token, e o
erro aparece no log.

### Guards

- **`JwtAuthGuard`** valida a assinatura do token (`JwtStrategy`) e coloca o conteúdo decodificado em `req.user`.
  A cada requisição o `JwtStrategy` também **consulta o `usuario` no banco**: se a conta foi desativada
  (`usuario_status = 0`) ou removida, o token já emitido **deixa de valer na hora** (`401`), sem esperar a expiração.
  O perfil usado pelo `RolesGuard` também vem do banco, então rebaixar um síndico tem efeito imediato.
- **`RolesGuard`** + **`@Roles('SINDICO' | 'MORADOR')`** comparam `req.user.usuarioPerfil` com os perfis exigidos pela
  rota. Sem `@Roles(...)`, qualquer perfil autenticado passa.
- **`@CurrentUser()`** é um decorator de parâmetro que entrega o `req.user` já validado. Serve para pegar o `moradorId`
  sem nunca confiar no que o cliente manda no corpo da requisição (é assim que os outros microsserviços também devem
  tratar, por exemplo, `POST /reserva` e `POST /ocorrencia`).

### Quem pode o quê

| Operação | Quem pode |
|---|---|
| `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout` e `GET /health` | qualquer um (rotas públicas) |
| `GET` de bloco e de imóvel (lista e detalhe) | qualquer usuário autenticado (no detalhe do imóvel, o `MORADOR` não vê CPF/e-mail/telefone dos moradores vinculados) |
| `GET` da **lista** de moradores e da **lista** de relações | só `SINDICO` (dados pessoais — LGPD) |
| `GET /morador/:id` e `GET /morador-imovel/:id` | `SINDICO` (qualquer registro) ou o próprio morador (`moradorId` do token); outro morador recebe `403` |
| Escrita (`POST` / `PATCH` / `DELETE`) de bloco / imóvel / morador / relação | só `SINDICO` |
| Tudo em `usuario` (criar conta, listar, trocar senha, revogar) | só `SINDICO` |

## Estrutura de pastas

```
ms-moradores/
├── prisma/
│   ├── schema.prisma          # schema do banco condominio_moradores
│   └── migrations/            # migrations (SQL de criação das tabelas)
├── prisma.config.ts           # config do Prisma 7 (schema, migrations, DATABASE_URL)
├── test/                      # testes e2e e helpers (mock do Prisma)
├── src/
│   ├── main.ts                 # bootstrap (porta 7522)
│   ├── app.constants.ts        # PREFIXO_API (API_PREFIX; vazio por padrão)
│   ├── app.module.ts           # módulo raiz, amarra todos os módulos
│   │
│   ├── generated/prisma/       # Prisma Client GERADO (não versionado: rode `npx prisma generate`)
│   ├── prisma/                 # PrismaService (client + adapter MariaDB) — módulo @Global
│   ├── events/                 # EventsService — publica no RabbitMQ
│   ├── health/                 # GET /health (API + banco), usado pelo Docker e pelo Jenkins
│   ├── common/filters/         # filtro global de exceções do Prisma
│   ├── common/logging/         # log de acesso (quem/o quê/de onde) e IP do cliente
│   ├── common/validators/      # validadores próprios: CPF e política de senha
│   │
│   ├── auth/
│   │   ├── auth.controller.ts  # POST /auth/login, /auth/refresh, /auth/logout e GET /auth/me
│   │   ├── auth.service.ts     # login, resolução de moradorId, emissão do JWT e do refresh token
│   │   ├── dto/                # corpos de login, refresh e logout
│   │   ├── strategies/jwt.strategy.ts
│   │   ├── guards/jwt-auth.guard.ts
│   │   ├── guards/roles.guard.ts
│   │   └── decorators/roles.decorator.ts, current-user.decorator.ts
│   │
│   ├── bloco/                  # CRUD de bloco
│   ├── imovel/                 # CRUD de imovel (filtro por bloco/tipo)
│   ├── morador/                # CRUD de morador (busca por nome/CPF/e-mail)
│   ├── usuario/                # CRUD de usuario (hash de senha, nunca expõe o hash)
│   └── morador-imovel/         # CRUD da relação + PATCH /:id/encerrar
│       └── cada módulo acima segue o mesmo padrão:
│           ├── <nome>.module.ts
│           ├── <nome>.controller.ts
│           ├── <nome>.service.ts
│           └── dto/create-<nome>.dto.ts, update-<nome>.dto.ts
│
├── .env.example
├── .infisical.yaml            # vínculo com o projeto no Infisical
├── Dockerfile / docker-compose.yml / docker/entrypoint.sh
├── package.json
├── tsconfig.json
└── nest-cli.json
```

## Guia de instalação do zero (outra máquina)

Passo a passo para quem **nunca rodou o projeto**. Antes de começar, três fatos sobre o ambiente:

- **O banco é o MySQL 5.7 do servidor da faculdade** (`edumysql.acesso.rj.senac.br`, porta 3306, banco
  `20262m_prj5_condominio_morador`). Ele **não** roda em container. O acesso exige estar na rede do Senac (ou na VPN), e
  usuário e senha vêm do grupo, pelo Infisical.
- **O usuário da aplicação só tem `SELECT/INSERT/UPDATE/DELETE`** nesse banco. As tabelas foram criadas pelo professor
  com o script `prisma/migrations/20261019000000_init/migration.sql`; o Prisma Migrate **não** roda no servidor.
- **A API atende na raiz** (sem prefixo; o servidor publica em `/condominio/morador` e retira o trecho) e escuta na
  porta **7522**.

Escolha um dos dois caminhos:

| | Caminho A — Docker | Caminho B — Manual |
|---|---|---|
| Instala | Git + Docker | Git + Node.js (+ MySQL local e RabbitMQ opcionais) |
| Dificuldade | Baixa | Média |
| Quando usar | Demonstração, "só quero ver rodando" | Desenvolvimento com recarga automática (`start:dev`) |
| Banco | o do servidor (rede do Senac/VPN) | o do servidor **ou** um MySQL local |

> **Requisitos mínimos da máquina:** ~4 GB de RAM livres, ~3 GB de disco (imagens Docker) e internet no primeiro uso.
> Portas livres: **7522** (API), **5672** e **15672** (RabbitMQ).

### Variáveis de ambiente necessárias

As duas formas precisam das mesmas variáveis (detalhes na seção [Variáveis de ambiente](#variáveis-de-ambiente)).
Elas ficam no **Infisical** (ambiente `dev`) e **nunca no Git**:

| Variável | Obrigatória | Observação |
|---|---|---|
| `DATABASE_URL` | sim | `mysql://<usuario>:<senha>@edumysql.acesso.rj.senac.br:3306/20262m_prj5_condominio_morador` — senha com `@`, `#`, `/` etc. precisa ser codificada (`@` → `%40`) |
| `JWT_SECRET` | sim | texto longo e aleatório |
| `ADMIN_SENHA` | recomendada | senha do síndico inicial (mínimo 8 caracteres; o ideal é seguir a [política de senha](#política-de-senha): 8 a 16, com maiúscula, minúscula, número e caractere especial). Sem ela nenhum síndico é criado e não há como fazer login |
| `SWAGGER_ENABLED` | não | `true` liga o Swagger (a imagem Docker sobe com ele **desligado**); veja [Hardening e observabilidade](#hardening-e-observabilidade) |

Quem não tem acesso ao Infisical cria um arquivo `.env` na raiz com as mesmas variáveis (modelo em `.env.example`).

### Caminho A — com Docker

**1. Instale as ferramentas**

| Sistema | O que instalar |
|---|---|
| **Windows 10/11** | [Git for Windows](https://git-scm.com/download/win) e [Docker Desktop](https://www.docker.com/products/docker-desktop/) (marque "Use WSL 2" no instalador; se pedir, habilite a virtualização na BIOS e reinicie) |
| **macOS** | [Git](https://git-scm.com/download/mac) (ou `xcode-select --install`) e [Docker Desktop](https://www.docker.com/products/docker-desktop/) |
| **Linux (Ubuntu/Debian)** | `sudo apt update && sudo apt install -y git` e o [Docker Engine com o plugin Compose](https://docs.docker.com/engine/install/ubuntu/). Depois: `sudo usermod -aG docker $USER` e reabra o terminal |

Abra o Docker Desktop e espere indicar "Docker Desktop is running" (no Linux o serviço já sobe sozinho). Confira:

```bash
git --version
docker --version
docker compose version
```

**2. Baixe o projeto**

```bash
git clone https://github.com/BeSenna/Moradores-Proptech.git
cd Moradores-Proptech
```

**3. Forneça as variáveis**

*Com Infisical* (precisa de Node.js e do acesso ao projeto do grupo):

```bash
npm install                  # instala também o CLI do Infisical (@infisical/cli)
npx infisical login          # abre o navegador; use a conta convidada para o projeto
```

*Sem Infisical:* crie o `.env` na raiz, ao lado do `docker-compose.yml`:

```env
DATABASE_URL="mysql://<usuario>:<senha>@edumysql.acesso.rj.senac.br:3306/20262m_prj5_condominio_morador"
JWT_SECRET="um-segredo-longo-e-aleatorio"
ADMIN_SENHA="Uma-senha-forte-1"
```

O compose **se recusa a subir** sem `DATABASE_URL` e `JWT_SECRET` (aparece `required variable ... is missing a value`).

**4. Suba tudo** (API + RabbitMQ)

```bash
npx infisical run --env=dev -- docker compose up --build     # com Infisical
docker compose up --build                                    # sem Infisical (lê o .env)
```

Na primeira vez leva alguns minutos. Está pronto quando aparecer no log `Nest application successfully started` e
`MS Moradores rodando em http://localhost:7522`. Deixe o terminal aberto (ou acrescente `-d` para rodar em segundo plano).

**5. Confirme que funcionou**

- Health check: <http://localhost:7522/health> (deve responder `{"status":"Healthy",...}`)
- Swagger (documentação interativa): <http://localhost:7522/docs> — a imagem Docker sobe com o Swagger **desligado**;
  para ligar, defina `SWAGGER_ENABLED=true` (Infisical ou `.env`)
- Login:
  ```bash
  curl -X POST http://localhost:7522/auth/login \
    -H "Content-Type: application/json" \
    -d '{"usuarioLogin":"admin","senha":"SUA_ADMIN_SENHA"}'
  ```
  A resposta traz o `accessToken`.
- Painel do RabbitMQ: <http://localhost:15672> (usuário `guest`, senha `guest`).

**6. Parar**

```bash
docker compose down
```

O banco é o do servidor, então `docker compose down` não apaga dado nenhum.

### Caminho B — manual, sem Docker

**1. Instale os pré-requisitos**

| Programa | Versão | Windows | macOS | Ubuntu/Debian |
|---|---|---|---|---|
| **Git** | qualquer | [git-scm.com](https://git-scm.com/download/win) | `xcode-select --install` | `sudo apt install -y git` |
| **Node.js + npm** | **22.12+ ou 24** (exigência do Prisma 7; o Docker usa `node:24-slim`) | [nodejs.org](https://nodejs.org/en/download) (LTS 22.x ou 24.x) | `brew install node@24` | via [nvm](https://github.com/nvm-sh/nvm): `nvm install 24` |
| **MySQL** *(só para banco local)* | 5.7 ou 8.x | [MySQL Installer](https://dev.mysql.com/downloads/installer/) | `brew install mysql` | `sudo apt install -y mysql-server` |
| **RabbitMQ** *(opcional)* | 3.x | [rabbitmq.com/install-windows](https://www.rabbitmq.com/docs/install-windows) | `brew install rabbitmq` | `sudo apt install -y rabbitmq-server` |

> O RabbitMQ **não é necessário** para o CRUD funcionar: sem ele, a API só registra um aviso no log ao tentar publicar
> eventos. Com Docker, a forma mais simples é:
> `docker run -d --name rabbitmq -p 5672:5672 -p 15672:15672 rabbitmq:3-management`

Confira: `node -v` (v22.12 ou superior, ou v24.x), `npm -v`, `git --version`.

**2. Escolha o banco**

- **Servidor da faculdade (recomendado):** nada a instalar. Basta estar na rede do Senac/VPN e usar a `DATABASE_URL` do
  servidor. As tabelas já existem (criadas pelo professor).
- **MySQL local** (para testar à vontade): crie o banco e rode as migrations. Entre no MySQL e execute:
  ```sql
  CREATE DATABASE condominio_moradores CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  CREATE USER 'proptech'@'127.0.0.1' IDENTIFIED BY 'troque-esta-senha';
  GRANT ALL PRIVILEGES ON condominio_moradores.* TO 'proptech'@'127.0.0.1';
  FLUSH PRIVILEGES;
  ```
  e use
  `DATABASE_URL="mysql://proptech:troque-esta-senha@127.0.0.1:3306/condominio_moradores?allowPublicKeyRetrieval=true"`.
  Use `127.0.0.1` (não `localhost`: no MySQL são contas diferentes). No MySQL 8, o `allowPublicKeyRetrieval=true` evita
  falha na primeira conexão; no 5.7 ele é inofensivo.

**3. Baixe o projeto e instale as dependências**

```bash
git clone https://github.com/BeSenna/Moradores-Proptech.git
cd Moradores-Proptech
npm install
```

**4. Forneça as variáveis**

Com Infisical: `npx infisical login` (uma vez). Sem Infisical: `cp .env.example .env` (no Windows:
`copy .env.example .env`) e edite o `.env` com as variáveis da tabela acima. As variáveis do Infisical têm
**prioridade** sobre o `.env`.

**5. Gere o client do Prisma** (e, só em banco **local**, crie as tabelas)

```bash
npx prisma generate
npx prisma migrate deploy      # SOMENTE em MySQL local; no servidor da faculdade NÃO rode
```

> No Prisma 7 o client é **gerado dentro do projeto** (`src/generated/prisma`), e essa pasta **não vai para o Git**.
> Por isso o `npx prisma generate` é obrigatório em toda máquina nova e sempre que o `prisma/schema.prisma` mudar. Sem
> ele, o build falha com `Cannot find module '../generated/prisma/client'`. O `migrate deploy` precisa criar tabelas; no
> servidor da faculdade o usuário não tem essa permissão (erro `CREATE command denied`).

**6. Inicie a API**

```bash
npm run start:dev                  # com Infisical (padrão da equipe): infisical run --env=dev -- nest start --watch
npx nest start --watch             # sem Infisical (só com o .env)
npm run build && npm run start:prod   # produção
```

O CLI do Infisical já vem nas dependências de desenvolvimento (`@infisical/cli`), então o `npm install` basta.
Está no ar quando aparecer `MS Moradores rodando em http://localhost:7522`.

**7. Confirme que funcionou**

```bash
npm test                                       # 14 suítes, 210 testes; não precisam de MySQL (mas precisam do `prisma generate`)
curl -X POST http://localhost:7522/auth/login \
  -H "Content-Type: application/json" \
  -d '{"usuarioLogin":"admin","senha":"SUA_ADMIN_SENHA"}'
```

Abra também <http://localhost:7522/health> e <http://localhost:7522/docs> (Swagger; fora de produção ele já vem ligado).

### Conectando o frontend

O navegador **não fala direto** com este serviço. O front (outro projeto) usa a base `/condominio/gateway/morador`, e o
gateway repassa para o Moradores (direto em `http://10.136.38.50:7522/<rota>` ou pelo endereço público
`/condominio/morador/<rota>`). O gateway precisa encaminhar o header `Authorization`, os métodos `PATCH`/`DELETE` e os
corpos de erro 400/401/403 sem alterar. Ao cadastrar moradores para testar, use **CPFs válidos** (a API confere os dígitos
verificadores; `529.982.247-25` é um exemplo). Em desenvolvimento local, a base é `http://localhost:7522`. Entre com o
síndico criado pelo `ADMIN_SENHA`.

### Problemas comuns

| Sintoma | Causa e solução |
|---|---|
| `404 Not Found` em `/api/...` | Não existe `/api`: as rotas ficam na raiz. Exemplo: `/auth/login` (local) ou `/condominio/morador/auth/login` (endereço público) |
| `404` ao acessar `/condominio/morador/condominio/morador/...` | O prefixo foi duplicado. Use só um: `http://academico3.rj.senac.br/condominio/morador/health` (público) ou `http://localhost:7522/health` (local) |
| `port is already allocated` / `EADDRINUSE` | Outra aplicação usa 7522, 5672 ou 15672. Pare a API local (Ctrl+C) antes de subir o Docker, ou mude a porta à esquerda em `ports:` do `docker-compose.yml` |
| `required variable DATABASE_URL is missing a value` | O compose não achou as variáveis. Rode com `npx infisical run --env=dev -- docker compose up --build` ou crie o `.env` |
| `CREATE command denied` / `P3014` | O usuário do servidor só tem `SELECT/INSERT/UPDATE/DELETE`. Não rode `prisma migrate` no servidor; peça ao professor para executar `prisma/migrations/20261019000000_init/migration.sql` |
| `Table '...' doesn't exist` / `P2021` | As tabelas ainda não foram criadas nesse banco. Peça ao professor para rodar o script SQL (ou rode `npx prisma migrate deploy` num MySQL **local**) |
| `P1001: Can't reach database server` / timeout | Sem rede até o servidor: confira se está na rede do Senac/VPN, e o host/porta/usuário/senha da `DATABASE_URL` |
| `Access denied for user` | Usuário/senha da `DATABASE_URL` errados (lembre de codificar `@` como `%40` na senha) |
| `pool timeout` só com `npm run start:dev` (e funciona com `npx nest start`) | O Infisical está injetando uma `DATABASE_URL` diferente da do `.env`. Corrija o segredo no ambiente `dev` do Infisical (e **salve**) |
| `You are not logged in` ao rodar `npm run start:dev` | Rode `npx infisical login`; ou use `npx nest start --watch` com o `.env` |
| `Cannot find module '../generated/prisma/client'` | O client não foi gerado. Rode `npx prisma generate` (a pasta `src/generated` não é versionada) |
| `Cannot find module './internal/class.ts'` ao rodar o build compilado | Client gerado com imports `.ts`. Confira no `schema.prisma`: `importFileExtension = ""` (com **i minúsculo**) e rode `npx prisma generate` de novo |
| `Environment variable not found: DATABASE_URL` ao rodar `npx prisma migrate ...` | Crie o `.env` na raiz ou rode via `npx infisical run --env=dev -- npx prisma ...` |
| `Cannot connect to the Docker daemon` / `docker: command not found` | Docker Desktop não está aberto/instalado. Abra-o e espere ficar "running" |
| Docker Desktop não inicia no Windows | Habilite a virtualização na BIOS e o WSL 2 (`wsl --install` no PowerShell como administrador) e reinicie |
| No Windows o container reinicia com `set: Illegal option -` ou `no such file` em `entrypoint.sh` | Final de linha CRLF. O repositório traz um `.gitattributes` que força LF; se o clone foi feito sem ele: `git rm --cached -r . && git reset --hard` (ou clone de novo) |
| `npm install` ou `prisma generate` falha por versão do Node | O Prisma 7 exige Node 22.12+ (ou 24). Confira `node -v`; com nvm: `nvm install 24 && nvm use 24` |
| `404` em `/docs` | O Swagger está desligado (imagem Docker/produção). Defina `SWAGGER_ENABLED=true` e reinicie |
| `docker ps` mostra o container `unhealthy` | O `HEALTHCHECK` consulta `/health` e o banco não respondeu. Veja o log (`Health check falhou: ...`) e confira VPN/rede e a `DATABASE_URL` |
| `400` ao criar usuário ou trocar a senha, com mensagem sobre a senha | A senha não segue a [política](#política-de-senha) (8 a 16 caracteres, maiúscula, minúscula, número e caractere especial) |
| Login do síndico retorna 401 | O síndico só é criado se `ADMIN_SENHA` tem 8+ caracteres e **ainda não existe** síndico ativo. Veja o log da API |
| Aviso de RabbitMQ no log (`ECONNREFUSED ... :5672`) | Normal sem o broker; a API continua funcionando (só os eventos não são publicados). Para ver os eventos, siga [Vendo os eventos publicados](#vendo-os-eventos-publicados-opcional) |

---

## Deploy (Jenkins)

**Deploy** é o ato de publicar a nova versão no servidor. Aqui ele é automático: o **Jenkins** (um robô de entrega
contínua da faculdade) pega o código do GitHub, monta a imagem Docker e troca o container antigo pelo novo. O disparo é
agendado no próprio Jenkins (não há agendamento no repositório) e o pipeline está no arquivo **`Jenkinsfile`**
(agente Linux, `sh`). No job do Jenkins, use *Pipeline script from SCM*, branch `*/main` e "Script Path" `Jenkinsfile`.

O pipeline faz, em ordem:

| # | Etapa | O que acontece |
|---|---|---|
| 1 | **Checkout GitHub** | baixa a branch `main` |
| 2 | **Fetch Secrets - Infisical** | busca os segredos no Infisical (`infisical export`, ambiente `dev`, pasta `/`) com o token guardado no Jenkins na credencial **`tokenbernardocondominio`** (tipo *Secret text*; Machine Identity com Token Auth, somente leitura), grava um `.env` temporário e remove as aspas dos valores (`sed`) |
| 3 | **Validar Docker Compose** | `docker compose config --quiet` confere se o `docker-compose.yml` está correto |
| 4 | **Construir Imagem Docker** | `docker compose build api` |
| 5 | **Deploy Docker** | `docker compose up -d --no-build --no-deps --force-recreate api`: recria só a API (o RabbitMQ do compose é para uso local; no servidor vale o `RABBITMQ_URL` do Infisical) |
| 6 | **Verificar Container** | confere se o container `proptech-moradores` está rodando e mostra a versão do Node; depois consulta `/health` (API **e** banco) por até 45 s. Se o `/health` falhar, o build fica *instável* (amarelo), sem desfazer o deploy |
| — | **post / always** | apaga o `.env`, então nenhum segredo fica no disco do Jenkins |

A imagem (`Dockerfile`) é *multi-stage*: só o código compilado e as dependências de produção vão para a imagem final,
que roda como usuário `node` (não root).

**Trocou a senha do banco?** Ela fica só no segredo `DATABASE_URL` do Infisical (ambiente `dev`). Atualize lá (com a
senha codificada: `@` → `%40`, `#` → `%23`, `/` → `%2F`, `$` → `%24`) e rode o job de novo para recriar o container.
Quem roda localmente também atualiza o próprio `.env`. Nenhum arquivo do repositório guarda a senha.

## Banco de dados

O schema (`prisma/schema.prisma`) espelha o banco do servidor. As tabelas são `bloco`, `imovel`, `morador`, `usuario`,
`morador_imovel` e `refresh_token`.

**Quem cria as tabelas?** Não é a API. O usuário da aplicação só tem permissão de ler e gravar dados; criar ou alterar
tabelas é trabalho do professor, que executa os scripts SQL das *migrations* (pasta `prisma/migrations`).

| Onde | Como as tabelas são criadas |
|---|---|
| **Servidor da faculdade** (MySQL 5.7) | O **professor** executa `prisma/migrations/20261019000000_init/migration.sql` (cria só as tabelas; o banco já existe). O usuário da aplicação não tem permissão de `CREATE`/`ALTER` |
| **Servidor da faculdade, banco que já existe** | Para a tabela do refresh token, o professor executa só `prisma/migrations/20261130000000_refresh_token/migration.sql`. Não altera nenhuma tabela existente |
| **MySQL local** (desenvolvimento) | `npx prisma migrate deploy` (migrations `20261019000000_init` e `20261130000000_refresh_token`) |

**Em tempo de execução** a API só precisa de `SELECT/INSERT/UPDATE/DELETE`: todas as exclusões são lógicas
(`UPDATE` do `*_status`).

### Alterando o schema

Qualquer mudança nas tabelas do servidor precisa ser pedida ao professor:

1. Altere o `prisma/schema.prisma`.
2. Num MySQL **local**, gere a migration sem aplicar: `npx prisma migrate dev --name <descricao> --create-only`.
3. Envie ao professor o arquivo `prisma/migrations/<data>_<descricao>/migration.sql` gerado.
4. Rode `npx prisma generate` e versione a pasta da migration.

### Síndico inicial (automático)

Criar um `usuario` exige já estar logado como síndico, o que cria um "ovo e galinha". Para resolver, ao subir, a API cria
sozinha o primeiro síndico **se não existir nenhum síndico ativo**, usando `ADMIN_LOGIN` (padrão `admin`) e
`ADMIN_SENHA` (mínimo 8 caracteres; se não seguir a [política de senha](#política-de-senha), a conta é criada mesmo assim
e um aviso aparece no log). Sem `ADMIN_SENHA`, nada é criado e um aviso aparece no log. Depois do primeiro start a rotina
não faz mais nada. Troque a senha em `PATCH /usuario/:id/senha`. Os moradores comuns são criados depois, pelo síndico, em
`POST /usuario`; as senhas ficam no banco só como hash.

### Testes automatizados

```bash
npm test            # unitários (src/**/*.spec.ts) + e2e (test/*.e2e-spec.ts)
npm run test:cov    # com cobertura
```

São **14 suítes e 210 testes**. Rodam sem MySQL e sem RabbitMQ (o Prisma e os eventos são simulados), mas precisam do
`npx prisma generate`. Cobrem login e refresh token, guards e permissões por perfil, revogação de token ao desativar
usuário, validações dos DTOs, CRUD de moradores, estado derivado das relações, eventos publicados, o JSON do Swagger, o
acesso do morador apenas aos próprios dados (LGPD), a validação de CPF e dos filtros de query (400 em vez de 500) e a
criação de usuário vinculado.

## Variáveis de ambiente

| Variável | Descrição |
|---|---|
| `DATABASE_URL` | String de conexão MySQL (`mysql://usuario:senha@host:3306/banco`). No servidor da faculdade: `...@edumysql.acesso.rj.senac.br:3306/20262m_prj5_condominio_morador` |
| `PORT` | Porta HTTP do serviço (padrão `7522`) |
| `JWT_SECRET` | Chave de assinatura do JWT. **Deve ser a mesma** no gateway (e nos outros microsserviços), para que todos validem o mesmo token. Obrigatória no Docker |
| `JWT_EXPIRES_IN` | Validade do `accessToken` (padrão `8h` no código; ex.: `15m`, `1h`, `7d`). No ambiente do grupo está em `15m` |
| `REFRESH_EXPIRES_DAYS` | Validade do refresh token, em dias (padrão `7`) |
| `RABBITMQ_URL` | URL de conexão do broker de eventos |
| `ADMIN_LOGIN` | Login do síndico inicial criado automaticamente (padrão `admin`) |
| `ADMIN_SENHA` | Senha do síndico inicial (mín. 8 caracteres; o ideal é seguir a [política de senha](#política-de-senha)). Sem ela, o síndico inicial não é criado |
| `SWAGGER_ENABLED` | `true` liga o Swagger, `false` desliga. Vazio: ligado fora de produção e **desligado** em produção (`NODE_ENV=production`, o caso da imagem Docker) |
| `API_PREFIX` | Prefixo da API (padrão vazio). Só use se um proxy passar a repassar o caminho completo |

## Referência da API

Esta seção lista todas as rotas. Elas valem a partir da raiz da API (ex.: `/auth/login`); no endereço público leve o
prefixo na frente (`/condominio/morador/auth/login`).

- 🔒 = exige `Authorization: Bearer <token>`.
- 👑 = exige, além do token, perfil `SINDICO`.

Para testar sem programar, use o Swagger (`/docs`, quando ligado), o Postman ou o `curl`.

### Saúde

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `GET` | `/health` | público | `200 {"status":"Healthy","checks":{"api":"up","database":"up"}}`; `503` com `status: "Unhealthy"` se o banco não responder em 3 s. Não revela detalhes do erro |

### Auth

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `POST` | `/auth/login` | público | `{ usuarioLogin, senha }` → `{ accessToken, expiresIn, refreshToken, refreshExpiresIn, usuario }` |
| `POST` | `/auth/refresh` | público | `{ refreshToken }` → mesmo formato do login, com tokens novos (o usado é revogado). `401` se for desconhecido, expirado, reutilizado ou de conta desativada |
| `POST` | `/auth/logout` | público | `{ refreshToken }` → `204`. Revoga a sessão; não dá erro se o token for desconhecido |
| `GET` | `/auth/me` | 🔒 | Retorna o payload decodificado do token atual |

<details>
<summary>Exemplo — POST /auth/login</summary>

Requisição:
```json
{ "usuarioLogin": "ana.souza", "senha": "minhasenha123" }
```

Resposta `201 Created`:
```json
{
  "accessToken": "eyJhbGciOiJIUzI1NiIs...",
  "expiresIn": 28800,
  "refreshToken": "mK3x9Qe2...",
  "refreshExpiresIn": 604800,
  "usuario": {
    "usuarioId": 42,
    "usuarioLogin": "ana.souza",
    "usuarioPerfil": "MORADOR",
    "moradorId": 7
  }
}
```

(`expiresIn` de exemplo para `8h`; com `JWT_EXPIRES_IN=15m` ele vale `900`.)

Resposta `401 Unauthorized` (login ou senha errados): `{ "message": "Login ou senha inválidos." }`
</details>

<details>
<summary>Exemplo — POST /auth/refresh e POST /auth/logout</summary>

Requisição (as duas rotas):
```json
{ "refreshToken": "mK3x9Qe2..." }
```

`POST /auth/refresh` → `200 OK`, mesmo corpo do login, com `accessToken` e `refreshToken` **novos** (guarde o novo).
`POST /auth/logout` → `204 No Content`, sem corpo.

Resposta `401 Unauthorized` (token desconhecido, expirado, já usado ou de conta desativada):
`{ "message": "Sessão expirada ou inválida. Faça login novamente." }`
</details>

### Bloco

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `POST` | `/bloco` | 👑 | Cria um bloco |
| `GET` | `/bloco?page=&pageSize=&status=&busca=` | 🔒 | Lista paginada, com contagem de imóveis por bloco |
| `GET` | `/bloco/:id` | 🔒 | Detalhe + lista de imóveis do bloco |
| `PATCH` | `/bloco/:id` | 👑 | Edição parcial |
| `DELETE` | `/bloco/:id` | 👑 | Soft-delete (`bloco_status = 0`) |

### Imóvel

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `POST` | `/imovel` | 👑 | Cria um imóvel (valida que o bloco existe) |
| `GET` | `/imovel?blocoId=&tipo=&status=` | 🔒 | Lista paginada, filtrável por bloco e tipo |
| `GET` | `/imovel/:id` | 🔒 | Detalhe + bloco + moradores vinculados (para o morador, só id e nome dos vinculados) |
| `PATCH` | `/imovel/:id` | 👑 | Edição parcial |
| `DELETE` | `/imovel/:id` | 👑 | Soft-delete (`imovel_status = 0`) |

### Morador

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `POST` | `/morador` | 👑 | Cria um morador (CPF e e-mail únicos) |
| `GET` | `/morador?busca=&status=` | 👑 | Lista paginada; `busca` procura em nome, CPF e e-mail |
| `GET` | `/morador/:id` | 🔒 | Detalhe + imóveis vinculados (síndico: qualquer um; morador: só o próprio, senão 403) |
| `PATCH` | `/morador/:id` | 👑 | Edição parcial |
| `DELETE` | `/morador/:id` | 👑 | Soft-delete (`morador_status = 0`) |

### Usuário

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `POST` | `/usuario` | 👑 | Cria uma conta (`senha` em texto puro no corpo, vira hash; precisa seguir a [política de senha](#política-de-senha)) |
| `GET` | `/usuario?perfil=` | 👑 | Lista paginada — nunca retorna o hash da senha |
| `GET` | `/usuario/:id` | 👑 | Detalhe |
| `PATCH` | `/usuario/:id` | 👑 | Edição (não troca senha por aqui) |
| `PATCH` | `/usuario/:id/senha` | 👑 | Troca de senha (`{ novaSenha }`, mesma política de senha) |
| `DELETE` | `/usuario/:id` | 👑 | Revoga o acesso (`usuario_status = 0`) |

<details>
<summary>Exemplo — POST /usuario</summary>

```json
{
  "usuarioLogin": "ana.souza",
  "senha": "Senha@1234",
  "usuarioPerfil": "MORADOR",
  "moradorImovelId": 15
}
```

`moradorImovelId` é opcional: se enviado, já vincula a conta criada a uma relação
`morador_imovel` existente (preenchendo `morador_imovel.usuario_id`).
</details>

### Relação (`morador_imovel`)

A relação liga **uma pessoa a um imóvel**, com um tipo (`PROPRIETARIO`, `INQUILINO`, `MORADOR` ou `TEMPORADA`) e datas de
início e fim.

> **Mesma pessoa em mais de uma relação:** para ser proprietário *e* morador do mesmo
> imóvel, crie duas relações (`PROPRIETARIO` e `MORADOR`); a segunda herda o login da
> primeira. Outras somas no mesmo imóvel retornam `409`.
>
> **Relações antigas:** ao iniciar, o serviço liga a conta do morador às relações ativas dele
> que ainda estão sem login (criadas antes dessa regra). Só age quando o morador tem uma única
> conta ativa, e não altera nada se não houver o que ajustar. O ajuste aparece no log como
> `Acesso herdado em N relação(ões) sem login`.

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| `POST` | `/morador-imovel` | 👑 | Cria o vínculo morador↔imóvel |
| `GET` | `/morador-imovel?moradorId=&imovelId=&tipoRelacao=&status=` | 👑 | Lista paginada, com `estado` derivado |
| `GET` | `/morador-imovel/:id` | 🔒 | Detalhe + morador + imóvel + bloco (síndico: qualquer um; morador: só as próprias, senão 403) |
| `PATCH` | `/morador-imovel/:id` | 👑 | Edição parcial |
| `PATCH` | `/morador-imovel/:id/encerrar` | 👑 | Define `morador_imovel_data_fim` |
| `DELETE` | `/morador-imovel/:id` | 👑 | Soft-delete (`morador_imovel_status = 0`) |

<details>
<summary>Exemplo — resposta com estado derivado</summary>

```json
{
  "moradorImovelId": 15,
  "moradorId": 7,
  "imovelId": 3,
  "moradorImovelTipoRelacao": "PROPRIETARIO",
  "moradorImovelDataInicio": "2021-03-12T00:00:00.000Z",
  "moradorImovelDataFim": null,
  "moradorImovelStatus": 1,
  "usuarioId": 42,
  "estado": "ATIVO"
}
```

`estado` (`ATIVO` / `ENCERRANDO` / `ENCERRADO`) **não é uma coluna do banco**: é
calculado a cada resposta comparando `morador_imovel_data_fim` com a data atual.
Veja [Decisões de design](#decisões-de-design).
</details>

### Paginação

Todo `GET` de listagem aceita `page` e `pageSize` (padrão `1` e `20`). Filtros com valor inválido (ex.: `status=abc`,
`tipo=XYZ`) retornam `400`. Resposta no formato:

```json
{
  "data": [ /* ... */ ],
  "total": 142,
  "page": 1,
  "pageSize": 20,
  "totalPages": 8
}
```

## Eventos RabbitMQ

Um **evento** é um aviso de que algo aconteceu ("um morador foi cadastrado"). O serviço **publica** esses avisos numa
fila do RabbitMQ para que outros microsserviços possam reagir. O `EventsService` (`src/events/`) publica, e nunca
consome, três eventos:

| Evento | Disparado em | Quando | Previsto para ser lido por |
|---|---|---|---|
| `morador.cadastrado` | `POST /morador` | sempre | MS Serviços (cache local de nome) |
| `imovel.cadastrado` | `POST /imovel` | sempre | informativo |
| `morador_imovel.vinculado` | `POST /morador-imovel` | só se `moradorImovelTipoRelacao` for `PROPRIETARIO` ou `INQUILINO` | MS Financeiro (habilitar novas cobranças) |

> **Estado atual:** os eventos são publicados, mas **nenhum serviço os consome ainda**. A coluna "Previsto para ser lido
> por" descreve o plano.

A publicação usa `emit()` (*fire-and-forget*: dispara e não espera resposta). Se o RabbitMQ estiver indisponível, o
`EventsService` apenas registra um aviso em log; a requisição HTTP não falha por isso. Os eventos vão para a fila
`ms_moradores_events`.

### Vendo os eventos publicados (opcional)

Sem um RabbitMQ rodando, a API funciona normalmente, mas cada cadastro gera no log um aviso como
`Falha ao publicar evento "morador.cadastrado" no RabbitMQ: ... ECONNREFUSED ... :5672`. Isso **não é erro**: o
cadastro foi salvo e só o evento deixou de ser publicado. Para ver os eventos de verdade, suba um RabbitMQ local:

**1. Suba só o RabbitMQ** (o `docker-compose.yml` já tem o serviço; o banco não é afetado):

```bash
docker compose up -d rabbitmq
```

**2. Aponte a API para ele.** No `.env` (ou no Infisical, se estiver usando):

```env
RABBITMQ_URL="amqp://guest:guest@localhost:5672"
```

**3. (Re)inicie a API depois que o RabbitMQ estiver no ar** (`Ctrl+C` e `npx nest start`). A API só conecta ao broker
quando publica o primeiro evento; um evento publicado enquanto o broker estava fora do ar **é perdido** (não há reenvio).

**4. Gere um evento.** No Postman ou no Swagger, cadastre um bloco, um imóvel e um morador. Cada `POST` de imóvel,
morador e vínculo (`PROPRIETARIO` ou `INQUILINO`) publica um evento.

**5. Veja a mensagem no painel do RabbitMQ.** Abra <http://localhost:15672> (usuário `guest`, senha `guest`) →
aba **Queues and Streams** → fila **`ms_moradores_events`** → **Get messages**. Deixe *Ack Mode* em
`Nack message requeue true` (a mensagem continua na fila) e clique em **Get Message(s)**. O corpo é assim:

```json
{ "pattern": "morador.cadastrado", "data": { "moradorId": 7, "moradorNome": "Ana Beatriz Souza", "moradorStatus": 1 } }
```

O campo `pattern` é o nome do evento e `data` é o conteúdo. A fila é `durable` e as mensagens são persistentes: ficam
guardadas até alguém consumir. Como nenhum serviço consome hoje, elas só se acumulam; **Purge Messages** limpa a fila.

**6. Quando terminar**, pare o broker com `docker compose stop rabbitmq` (ou `docker compose down` para removê-lo).

> O endereço para a API rodando **dentro** do Docker Compose (`docker compose up` sem `--no-deps`) é
> `amqp://guest:guest@rabbitmq:5672` (o nome do serviço, não `localhost`). O compose já usa esse valor quando o
> `RABBITMQ_URL` não está definido.

## Hardening e observabilidade

**Hardening** é "endurecer" a aplicação: reduzir o que um atacante poderia explorar. **Observabilidade** é conseguir
enxergar o que a aplicação está fazendo (saúde e logs). Estas são as medidas já aplicadas, seguindo o material da
disciplina.

### Hardening — o que já está aplicado

| Medida | Como está no projeto |
|---|---|
| Credenciais fora do código | `DATABASE_URL`, `JWT_SECRET`, `ADMIN_SENHA` vêm do Infisical (ou `.env`, que não vai para o Git); a API não sobe sem `JWT_SECRET` |
| JWT com expiração e refresh token | `JWT_EXPIRES_IN` e refresh token com rotação, uso único e detecção de reuso (veja [Refresh token](#refresh-token)); conta desativada perde o acesso na hora |
| Validação de entrada | `ValidationPipe` com `whitelist` e `forbidNonWhitelisted`; filtros de query inválidos viram `400` |
| Autorização no servidor | `JwtAuthGuard` + `RolesGuard` em todas as rotas, e o morador só lê os próprios dados (LGPD) |
| Senha nunca em texto puro | hash bcrypt; o hash nunca sai nas respostas |
| Política de senha | veja abaixo |
| Swagger desligado em produção | veja abaixo |
| Docker | imagem oficial `node`, build em duas etapas, só dependências de produção, usuário `node` (não root), `HEALTHCHECK` |
| Health check | `GET /health`, usado pelo `HEALTHCHECK` da imagem e pelo Jenkins |

#### Política de senha

Vale para criar usuário (`POST /usuario`) e trocar senha (`PATCH /usuario/:id/senha`): **de 8 a 16 caracteres, com letra
maiúscula, minúscula, número e caractere especial**. Fora disso a API responde `400` dizendo qual requisito falta. O
frontend aplica a mesma regra (`src/lib/senha.ts`), mas quem garante é o backend. O **login não valida** a política, então
contas criadas antes dela continuam entrando. A `ADMIN_SENHA` do síndico inicial só gera um aviso no log se estiver fora
da política.

#### Swagger por ambiente

O Swagger (`/docs`) expõe toda a API publicamente, então em produção ele fica **desligado por padrão**:

| `SWAGGER_ENABLED` | `NODE_ENV` | Swagger |
|---|---|---|
| `true` | qualquer | ligado |
| `false` | qualquer | desligado |
| vazio | `production` (imagem Docker, servidor) | **desligado** |
| vazio | outro (`npm run start:dev`, testes) | ligado |

Para uma demonstração no servidor, defina `SWAGGER_ENABLED=true` no Infisical e recrie o container (rode o job de novo);
depois remova.

### Health check

`GET /health` (público, sem token) confere se a API está de pé e se o banco responde a um `SELECT 1`:

```json
{ "status": "Healthy", "checks": { "api": "up", "database": "up" } }
```

Se o banco não responder em 3 s, a resposta é `503` com `"status": "Unhealthy"` e `"database": "down"`; o motivo (sem
expor host, usuário ou senha) vai só para o log. O RabbitMQ não entra na checagem: sem ele a API continua atendendo. O
`Dockerfile` usa essa rota no `HEALTHCHECK` (`docker ps` mostra `healthy`/`unhealthy`) e o Jenkins a consulta no fim do
deploy.

### Logs

O Nest registra cada linha com data/hora e nível. O projeto acrescenta duas coisas, sempre respondendo **quem, o quê,
quando e de onde**:

```
[Nest] 530 - 11/09/2026, 4:22:02 PM  WARN [AuthService] Falha de login | usuario=admin | motivo=senha incorreta | ip=10.136.38.50
[Nest] 530 - 11/09/2026, 4:22:02 PM   LOG [AuthService] Login realizado | usuario=admin | id=1 | perfil=SINDICO | ip=200.10.20.30
[Nest] 530 - 11/09/2026, 4:22:03 PM   LOG [HTTP] POST /usuario 201 100ms | usuario=1 | ip=200.10.20.30
```

- **Login:** sucesso (`LOG`) e falha (`WARN`, com o motivo), com o IP.
- **Acesso:** uma linha por requisição, com método, rota, status, duração, id do usuário do token e IP. Níveis: `LOG`
  (2xx/3xx), `WARN` (4xx), `ERROR` (5xx).
- **IP:** atrás do gateway vale o primeiro endereço de `X-Forwarded-For`; serve só para log (o cabeçalho pode ser
  forjado), nunca para decisão de segurança.
- **Nunca é registrado:** senha, token, corpo e cabeçalhos da requisição, nem a query string (a busca pode conter CPF).
  O `/health` e os arquivos do Swagger também ficam de fora.
- **Falhas de infraestrutura** (banco, RabbitMQ, health check) saem como `ERROR`/`WARN` pelos serviços respectivos.

No servidor, veja com `docker logs -f proptech-moradores`. O formato é de texto simples; integrar a uma ferramenta de logs
(Seq, Elastic) ou de métricas (Prometheus, Grafana) fica como próximo passo.

## Decisões de design

Por que o código é do jeito que é. Cada item explica uma escolha e o motivo.

- **Soft-delete em tudo.** Todo `DELETE` muda a coluna `*_status` para `0` em vez de apagar a linha, preservando o
  histórico (vínculos, cobranças futuras etc.).
- **Estado da relação é derivado, não gravado.** `morador_imovel` não tem coluna de estado ATIVO/ENCERRANDO/ENCERRADO:
  o `MoradorImovelService` calcula isso a cada leitura, comparando `morador_imovel_data_fim` com a data de hoje. Assim o
  estado nunca fica desatualizado. A mesma validação (data_fim não pode ser anterior a data_inicio) é aplicada em
  `create`, `update` e `encerrar`, para que nenhuma rota consiga contornar a regra.
- **`usuario` sem FK direta para `morador`.** Veja [Modelo de dados](#modelo-de-dados).
- **Várias relações para a mesma pessoa.** Um morador pode ter relações com vários imóveis. No *mesmo* imóvel só é
  permitida a soma `PROPRIETARIO` + `MORADOR` (o dono que também mora lá); qualquer outra combinação de relações ativas
  (proprietário + inquilino, proprietário + temporada, inquilino + morador etc.) é recusada com `409` em `POST` e
  `PATCH`. Só conta o que está em vigor: relações encerradas ou inativas não impedem um novo tipo.
- **Um login por pessoa.** O acesso ao portal pertence à pessoa, não à relação. Ao criar uma relação para um morador
  que já tem uma conta ativa em outra relação, a nova relação herda o mesmo `usuario_id` (um único login enxerga todos os
  imóveis). Uma relação que já tem login não pode ser transferida para outro morador.
- **Senha nunca retorna na API.** `UsuarioService` usa um `select` explícito (constante `SEM_SENHA`) que exclui
  `usuario_senha_hash` de toda resposta, inclusive listagens.
- **Leitura de dados pessoais é restrita (LGPD).** `GET` de bloco e imóvel só exige autenticação (qualquer perfil). Já as
  listas de moradores e de relações são só do `SINDICO`; o detalhe de morador/relação é do síndico ou do próprio morador
  (`moradorId` do token), e o detalhe do imóvel esconde CPF/e-mail/telefone dos demais moradores para o perfil
  `MORADOR`. As escritas são restritas a `SINDICO`. Os outros microsserviços que validam `morador_id` via
  `GET /morador/:id` precisam encaminhar o token do síndico ou do próprio morador.
- **Filtros de query são validados.** `page`, `status`, `blocoId` etc. aceitam só inteiros e `tipo`/`tipoRelacao`/`perfil`
  só os valores do enum; caso contrário, `400` (decorators `@QueryInt` / `@QueryEnum` em `src/common/decorators`).
- **CPF é validado de verdade.** 11 dígitos e dígitos verificadores corretos
  (`src/common/validators/is-cpf.validator.ts`); `00000000000`, `11111111111` etc. são rejeitados.
- **`PATCH` com `null` limpa o campo.** E-mail, telefone, data de nascimento do morador e `moradorImovelDataFim`
  (reabre o vínculo) podem ser limpos enviando `null`.

## Limitações conhecidas e próximos passos

- Endpoints dedicados ao morador comum (ex.: `/me/imovel`, `/me/relacoes`) ainda não existem; hoje ele usa
  `GET /morador/:id` com o próprio `moradorId`, que já traz os imóveis vinculados.
- As tabelas do servidor da faculdade só podem ser criadas ou alteradas pelo professor (o usuário da aplicação não tem
  `CREATE`/`ALTER`); mudanças de schema seguem o fluxo da seção [Banco de dados](#banco-de-dados).
- Os testes automatizados não usam um MySQL real (Prisma simulado). Um próximo passo é uma suíte de integração contra
  um MySQL descartável (ex.: Testcontainers).
- Trocar a senha de um usuário (`PATCH /usuario/:id/senha`) revoga os refresh tokens dele, mas o `accessToken` já
  emitido continua valendo até vencer (por isso ele deve ter vida curta). Apenas desativar a conta o derruba na hora.
- Nenhum serviço consome os eventos do RabbitMQ ainda (veja [Eventos RabbitMQ](#eventos-rabbitmq)).
- Ainda **não** aplicados do material de Hardening: `enableCors()` está aberto para qualquer origem (o frontend usa o
  gateway, na mesma origem, então dá para restringir por variável de ambiente); o login não tem limite de tentativas; o
  filtro de erros do Prisma devolve a mensagem do Prisma ao cliente; e o `npm audit` aponta vulnerabilidades em
  dependências de produção (`mysql2`, `qs`) que dependem de atualização de versões.

## Acesso inicial e comandos do dia a dia

**Acesso inicial.** O síndico inicial é criado automaticamente na primeira subida, com o `ADMIN_LOGIN` (padrão `admin`)
e a `ADMIN_SENHA` definidos no Infisical (ou no `.env`). A senha **não** é documentada aqui. Os moradores comuns são
cadastrados depois pelo síndico (`POST /usuario`).

**Comando do dia a dia** (sobe API + RabbitMQ com os segredos do Infisical):

```bash
npx infisical run --env=dev -- docker compose up --build
```

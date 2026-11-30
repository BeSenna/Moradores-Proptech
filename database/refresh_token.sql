-- ============================================================================
-- MS Moradores (PropTech) — tabela do refresh token
-- Para um banco condominio_moradores que JÁ EXISTE (o do servidor da faculdade):
-- rode este arquivo UMA vez, ANTES de publicar a versão da API que traz o refresh token.
-- Ele só cria a tabela refresh_token; não altera nem apaga nenhuma tabela existente.
-- (Instalação do zero: database/Morador.sql já inclui esta tabela.)
-- Uso manual:  mysql -u USUARIO -p NOME_DO_BANCO < database/refresh_token.sql
-- ============================================================================

-- CreateTable
CREATE TABLE `refresh_token` (
    `refresh_token_id` INTEGER UNSIGNED NOT NULL AUTO_INCREMENT,
    `usuario_id` INTEGER UNSIGNED NOT NULL,
    `refresh_token_hash` CHAR(64) NOT NULL,
    `refresh_token_familia` CHAR(36) NOT NULL,
    `refresh_token_criado_em` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `refresh_token_expira_em` DATETIME(3) NOT NULL,
    `refresh_token_revogado_em` DATETIME(3) NULL,

    UNIQUE INDEX `uk_refresh_token_hash`(`refresh_token_hash`),
    INDEX `idx_refresh_token_usuario`(`usuario_id`),
    INDEX `idx_refresh_token_familia`(`refresh_token_familia`),
    PRIMARY KEY (`refresh_token_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `refresh_token` ADD CONSTRAINT `refresh_token_usuario_id_fkey` FOREIGN KEY (`usuario_id`) REFERENCES `usuario`(`usuario_id`) ON DELETE CASCADE ON UPDATE CASCADE;

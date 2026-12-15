# dsh-session-grove — Grupos livres

[English](../../README.md) · [简体中文](../../README.zh.md) · **Português**

`dsh-session-grove` adiciona uma camada de agrupamento livre à barra lateral do DSH Desktop. Você pode reunir no mesmo grupo sessões de diferentes espaços de trabalho **sem alterar** sua vinculação oficial, seus registros ou o arquivo `workspace.json`; o plugin mantém suas atribuições em um armazenamento separado.

## Instalação

Instale o `dsh-session-grove` pela **loja de plugins do DSH (dshmarket)** ou via CLI:

```bash
dsh plugin add dsh-session-grove
```

Reinicie o DSH Desktop quando solicitado pelo host. A atualização a partir do antigo pacote `dsh-session-groups` não migra dados automaticamente — consulte o [guia de migração](../MIGRATION-0.4.md).

## Recursos principais

- **Grupos aninhados livres e arrastar e soltar**: alterne entre a visualização oficial de espaços de trabalho e Grupos livres; suporte a até 8 níveis de aninhamento, reordenação e alteração de grupo pai por arrasto (inclusive retorno à raiz), ícones e cores personalizados, recolhimento e redimensionamento da barra lateral.
- **Sessões entre espaços de trabalho**: agrupe sessões de qualquer espaço de trabalho, crie novas sessões dentro de um grupo, renomeie, arquive, faça fork ou copie o Session ID; pesquise por título, espaço de trabalho ou caminho de grupo com contadores de status no cabeçalho.
- **Congelamento por arquivamento**: estados de arquivamento independentes para sessões e grupos; arquivar um grupo bloqueia toda a sua subárvore contra alterações estruturais, mantendo as sessões abertas para leitura.
- **Múltiplos perfis com pré-visualização**: mantenha várias configurações de grupos nomeadas, confira uma pré-visualização somente leitura das diferenças antes de alternar, desfaça trocas e arquive perfis.
- **Organização inteligente com IA (opcional, desativada por padrão)**: utiliza apenas o `ctx.llm` do host; árvore de candidatos em cascata virtualizada para catálogos grandes, modos Rápido e Profundo com concorrência configurável (`1..8`), confirmação de estimativa fixada, pré-visualização editável virtualizada com seletor de destino sob demanda e mesclagem segura em duas etapas, aplicação protegida e desfazer estrito.
- **19 idiomas integrados e detalhes localizados**: todos os 19 dicionários de interface são empacotados de forma síncrona e acompanham o idioma do host em tempo real, com 19 READMEs nativos.

## Compatibilidade e dados

- **Faixa de compatibilidade DSH**: `>=0.2.0-rc.2 <0.4.0`, compatível com **DeepSeek Harness oficial `0.3.0-rc.2`** e **`DSH NEXT 2.0.28-next`**, além dos hosts `0.2.x` verificados.
- **Dados e backups**: os registros ficam em `<dshHome>/storages/` com backups `.bak` e recuperação atômica. Os dados oficiais de espaços de trabalho e sessões nunca são modificados; a desinstalação preserva os dados de grupos.
- **Configuração e controle por IA**: todas as opções (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) e a ferramenta `session_grove_control` vêm desativadas por padrão; ações destrutivas exigem confirmação explícita.

## Documentação

- [Guias ilustrados (em chinês)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Índice de documentação](../INDEX.md) · [Matriz de compatibilidade](../COMPATIBILITY.md) · [Internacionalização (i18n)](../I18N.md) · [Arquitetura](../ARCHITECTURE.md) · [Guia de migração](../MIGRATION-0.4.md)
- Licença: MIT

# dsh-session-grove — Grupos libres

[English](../../README.md) · [简体中文](../../README.zh.md) · **Español**

`dsh-session-grove` añade una capa de agrupación libre sobre la barra lateral de DSH Desktop. Permite reunir en un mismo grupo sesiones procedentes de distintos espacios de trabajo **sin alterar** su pertenencia oficial, sus registros ni `workspace.json`; el complemento guarda sus asignaciones en un almacén independiente.

## Instalación

Instala `dsh-session-grove` desde el **mercado de complementos de DSH (dshmarket)** o mediante la CLI:

```bash
dsh plugin add dsh-session-grove
```

Reinicia DSH Desktop cuando el host lo solicite. La actualización desde el antiguo identificador `dsh-session-groups` no migra datos automáticamente; consulta la [guía de migración](../MIGRATION-0.4.md).

## Funciones principales

- **Grupos anidados libres y arrastrar y soltar**: alterna entre la vista oficial de espacios de trabajo y Grupos libres; admite hasta 8 niveles de anidación, reordenación y cambio de grupo padre arrastrando (incluido mover a la raíz), iconos y colores personalizados, plegado y ajuste del ancho de la barra lateral.
- **Gestión de sesiones entre espacios de trabajo**: agrupa sesiones de cualquier espacio, crea nuevas sesiones dentro de un grupo, renombra, archiva, crea forks o copia el Session ID; busca por título, espacio de trabajo o ruta de grupo con contadores de estado en la cabecera.
- **Congelación por archivado**: estados de archivado independientes para sesiones y grupos; al archivar un grupo, todo su subárbol queda en solo lectura estructural mientras sus sesiones siguen pudiéndose abrir.
- **Perfiles múltiples con vista previa de cambios**: mantén varios esquemas de agrupación con nombre, revisa una vista previa de diferencias de solo lectura antes de cambiar, deshaz el cambio o archiva perfiles.
- **Organización inteligente con IA (opcional, desactivada por defecto)**: usa exclusivamente `ctx.llm` del host; árbol de candidatos en cascada virtualizado para listas grandes, modos Rápido y Profundo con concurrencia configurable (`1..8`), confirmación de estimación fijada en el pie, vista previa editable virtualizada con selector de destino bajo demanda y fusión segura en dos pasos, aplicación protegida y deshacer estricto.
- **19 idiomas integrados y detalles localizados**: los 19 diccionarios de interfaz se incluyen de forma síncrona y siguen al instante el idioma del host, junto con 19 archivos README nativos.

## Compatibilidad y datos

- **Rango de compatibilidad de DSH**: `>=0.2.0-rc.2 <0.4.0`, compatible con **DeepSeek Harness oficial `0.3.0-rc.1`** y **`DSH NEXT 2.0.27-next`**, además de hosts `0.2.x` verificados.
- **Datos y copias de seguridad**: los registros de grupos se guardan en `<dshHome>/storages/` con copias `.bak` y recuperación atómica. Nunca se escriben los datos oficiales de espacios de trabajo ni los registros de sesiones; desinstalar conserva tus grupos para futuras reinstalaciones.
- **Configuración y control por IA**: todos los interruptores opcionales (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) y la herramienta `session_grove_control` están desactivados por defecto; las acciones destructivas requieren confirmación explícita.

## Documentación

- [Guías ilustradas (en chino)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Índice de documentación](../INDEX.md) · [Matriz de compatibilidad](../COMPATIBILITY.md) · [Internacionalización (i18n)](../I18N.md) · [Arquitectura](../ARCHITECTURE.md) · [Guía de migración](../MIGRATION-0.4.md)
- Licencia: MIT

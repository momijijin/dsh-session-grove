# dsh-session-grove — Groupes libres

[English](../../README.md) · [简体中文](../../README.zh.md) · **Français**

`dsh-session-grove` ajoute une couche de regroupement libre à la barre latérale de DSH Desktop. Vous pouvez réunir dans un même groupe des sessions issues de différents espaces de travail **sans jamais modifier** leur appartenance officielle, leurs journaux ni `workspace.json` : le plugin enregistre ses propres affectations à part.

## Installation

Installez `dsh-session-grove` depuis le **marché de plugins DSH (dshmarket)** ou via la ligne de commande :

```bash
dsh plugin add dsh-session-grove
```

Redémarrez DSH Desktop lorsque l'hôte vous y invite. La mise à niveau depuis l'ancien identifiant `dsh-session-groups` ne migre pas automatiquement les données ; consultez le [guide de migration](../MIGRATION-0.4.md).

## Fonctionnalités clés

- **Groupes imbriqués et glisser-déposer** : basculez librement entre la vue officielle des espaces de travail et Groupes libres ; créez jusqu'à 8 niveaux d'imbrication, réorganisez ou déplacez les groupes par glisser-déposer (y compris vers la racine), choisissez icônes et couleurs, repliez les branches et redimensionnez la barre latérale.
- **Gestion de sessions multi-espaces de travail** : regroupez des sessions de différents espaces, créez une session directement dans un groupe, renommez, archivez, créez un fork ou copiez le Session ID ; recherchez par titre, espace de travail ou chemin de groupe avec compteurs d'état dans l'en-tête.
- **Verrouillage par archivage** : états d'archivage indépendants pour les sessions et les groupes ; archiver un groupe fige toute sa sous-arborescence en lecture seule sur le plan structurel tout en laissant ses sessions accessibles.
- **Profils nommés et aperçu des différences** : gérez plusieurs configurations de groupes, consultez un aperçu en lecture seule des écarts avant de basculer, annulez un changement ou archivez un profil.
- **Organisation intelligente par IA (optionnelle, désactivée par défaut)** : s'appuie uniquement sur `ctx.llm` de l'hôte ; arbre de sélection en cascade virtualisé pour les grands volumes, modes Rapide et Approfondi avec parallélisme réglable (`1..8`), confirmation d'estimation épinglée, aperçu modifiable virtualisé avec sélecteur de cible à la demande et fusion sécurisée en deux étapes, application protégée et annulation stricte.
- **19 langues intégrées et pages de détail localisées** : les 19 dictionnaires d'interface sont intégrés de façon synchrone et suivent la langue de l'hôte en direct, accompagnés de 19 fichiers README natifs.

## Compatibilité et données

- **Plage d'hôtes compatible** : `>=0.2.0-rc.2 <0.4.0`, prenant en charge **DeepSeek Harness officiel `0.3.0-rc.1`** et **`DSH NEXT 2.0.27-next`**, ainsi que les hôtes `0.2.x` vérifiés.
- **Stockage et sauvegardes** : les données de groupe sont stockées sous `<dshHome>/storages/` avec sauvegardes `.bak` et récupération atomique. Les fichiers officiels d'espaces de travail et de sessions ne sont jamais écrits ; la désinstallation conserve vos données de groupe.
- **Configuration et contrôle IA** : tous les commutateurs optionnels (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) ainsi que l'outil `session_grove_control` sont désactivés par défaut ; les actions destructrices demandent une confirmation explicite.

## Documentation

- [Guides illustrés (en chinois)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Index de la documentation](../INDEX.md) · [Matrice de compatibilité](../COMPATIBILITY.md) · [Internationalisation (i18n)](../I18N.md) · [Architecture](../ARCHITECTURE.md) · [Guide de migration](../MIGRATION-0.4.md)
- Licence : MIT

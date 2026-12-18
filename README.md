# Routine

Mod Claude Code : un panneau à côté de la conversation qui suit la merge request GitLab de la session, son ticket
Jira et les issues Sentry liées au ticket.

![Routine : la vue Session (MR, pipeline, ticket, fils) puis la vue Mes travaux, avec des données fictives](assets/routine.gif)

- **MR** : état (draft, fusionnable, mergée, fermée), conflits, retard sur la branche cible, rebase en un clic,
  passage draft / prête, taille du diff, auteur, assigné, relecteurs et leurs approbations.
- **Pipeline** : barre de progression des jobs, durée, jobs en échec, relance.
- **Jira** : statut, changement d'état, imputation de temps, description dépliable.
- **Sentry** : issues liées dans la description du ticket, lien direct et changement d'état.
- **Fils de discussion** non résolus, regroupés par fichier ; dans l'app desktop, un clic ouvre le diff ou le
  fichier à la ligne. Autres commentaires repliables.
- **Contexte par session** : la MR et le ticket suivis sont gardés par session (même après un redémarrage) et se
  mettent à jour selon ce que fait la session (MR créée, commit `ABC-123`, ticket modifié, MR ou ticket cités
  dans un prompt).
- **Temps du jour** : dans le cadre Jira, une estimation du temps passé aujourd'hui sur le ticket de la session,
  à corriger (pause, remise à zéro) et à imputer en un clic.
- **Mes travaux** : une seconde vue qui liste vos MR en cours ou récentes et vos tickets Jira, à commencer, en cours ou à clôturer.

Le mod n'appelle le modèle que par les boutons 🤖 de « Mes travaux » : ailleurs, il ne consomme aucun token. Les
actions qui écrivent (relance, rebase, imputation, état Sentry, clôture) demandent une confirmation.

Le mod observe les outils de la session une fois terminés, sans les intercepter : avant chaque requête au modèle, il
lit les nouvelles entrées du transcript. La sortie en direct des commandes et le passage en arrière-plan (ctrl+b)
restent disponibles.

## Prérequis

| Service | Nécessaire pour | Mise en place |
|---|---|---|
| [`glab`](https://gitlab.com/gitlab-org/cli) | tout le panneau | `glab auth login --hostname <votre GitLab>` |
| Connecteur Atlassian | cadre Jira | connecté dans Claude Code (`/mcp`) ; serveur et site Jira détectés si les options sont vides |
| Serveur MCP Sentry | cadre Sentry | connecté dans Claude Code (`/mcp`), puis options Sentry |
| App desktop Claude | ouvrir le diff ou le fichier depuis un fil | — |

Rien n'est réglé par défaut : sans les options Sentry, ce cadre n'apparaît pas. Options Atlassian et site Jira
vides : le mod prend le premier connecteur connecté qui expose Jira (outil `getJiraIssue`) et le premier site Jira
auquel il donne accès ; sans un tel connecteur, le cadre Jira n'apparaît pas. Les options, si elles sont remplies,
priment. Si un connecteur est réglé ou détecté mais pas connecté, le cadre dit quoi faire et ses actions sont masquées.

Options Atlassian vides, tout serveur MCP connecté qui expose un outil `getJiraIssue` peut être appelé par le mod sans
demande de permission (un appel de mod n'en demande pas) : des lectures, les écritures n'ayant lieu que sur un clic
dans le panneau. Remplir les options fixe le connecteur appelé.

## Installation

Depuis la marketplace [claude-mods](https://github.com/TristanEvano/claude-mods) (dépôts privés : votre compte GitHub
doit y avoir accès) :

```bash
claude plugin marketplace add https://github.com/TristanEvano/claude-mods
claude plugin install routine@claude-mods --scope user
```

## Options (`/config`, ou à l'installation)

| Option | Défaut | Rôle |
|---|---|---|
| Hôte GitLab | vide | hôte des dépôts suivis ; vide : tout dépôt que `glab` sait lire |
| Serveur MCP Atlassian | vide | nom exact affiché par `/mcp` ; vide : détecté (premier connecteur connecté exposant Jira), Jira désactivé s'il n'y en a pas |
| Site Jira | vide | ex. `example.atlassian.net` ; vide : détecté (premier site Jira du connecteur), Jira désactivé s'il n'y en a pas |
| Préfixes des tickets | vide | `mon-app=ABC, autre-app=XYZ` (par nom de dossier du dépôt) ou un seul préfixe ; vide : détecté dans chaque dépôt |
| Serveur MCP Sentry | vide | nom exact affiché par `/mcp` ; vide : Sentry désactivé |
| Hôte Sentry | vide | hôte des liens Sentry reconnus dans les tickets ; vide : Sentry désactivé |
| État de démarrage Jira (`startStatus`) | vide | état où « Commencer » fait passer un ticket (ex. `En cours`) ; vide : la première transition vers un état de la catégorie « en cours » |
| Chemin de clôture Jira (`closeStatus`) | vide | états ou transitions que « Clôturer » enchaîne, séparés par `>` (ex. `MR validée > A recetter`), 3 au plus ; vide : « Clôturer » propose les transitions possibles |

**Préfixe détecté :** sans option, le mod retient pour chaque dépôt le préfixe le plus fréquent (au moins trois
fois) dans ses 200 derniers commits et ses noms de branches. Un worktree `.claude/worktrees/<nom>` compte comme le
dépôt qui le contient.

**Connecteur Atlassian de claude.ai :** son nom est la partie entre `mcp__` et `__` des noms de ses outils
(`mcp__<serveur>__getJiraIssue`). Il n'est à régler que pour choisir un connecteur ou un site parmi plusieurs.

### Options d'un dépôt

Pour changer des options dans un seul dépôt, écrivez-les dans `.git/claude-mods/routine.json` de son clone (jamais
versionné, commun au clone et à ses worktrees). Les clés sont les noms des options (`gitlabHost`, `atlassianServer`,
`jiraSite`, `ticketPrefixes`, `sentryServer`, `sentryHost`, `startStatus`, `closeStatus`), les valeurs du texte écrit
comme dans `/config`. Une option absente du fichier garde sa valeur globale ; un fichier illisible est ignoré. Lu au
démarrage de la session.

```json
{ "sentryServer": "", "closeStatus": "A recetter" }
```

## Utilisation

- Le panneau s'ouvre seul dans l'app desktop ; dans le terminal : `/mr`. Avec le mod session-manager, le bouton `🧭` du
  bandeau l'ouvre ou le ferme.
- `/mr 123`, `/mr !123` ou `/mr feature/x` : rattache une MR à la session.
- `/mr ABC-42` : rattache un ticket.
- `/mr` seul : revient à la MR de la branche et à son ticket.
- Réduit en widget dans l'app desktop, le panneau affiche un résumé : la MR de la session, ou en vue « Mes
  travaux » le nombre de travaux par groupe (`📋 1 à commencer · 2 en cours · 1 à clôturer`).

## Temps du jour

Dans la vue Session, le cadre Jira affiche `⏱️ Temps  1 h 35 min aujourd'hui (estimé)` pour le ticket de la session :

- **Comptage automatique** : chaque activité de la session (prompt, requête au modèle, y compris celles d'un
  sous-agent, fin d'un tour de Claude) ajoute le temps écoulé depuis la précédente sur ce ticket. Un écart de plus de
  10 minutes compte comme une absence et n'est pas ajouté, sauf s'il se termine par le résultat d'un outil : une
  longue commande ou un long sous-agent compte alors en entier. Limite : une attente d'autorisation de plus de
  10 minutes avant cet outil est comptée aussi ; corrigez l'estimation avec ⏸ Pause ou ↺. Rien n'est compté quand
  Jira ne répond pas.
- **Plusieurs sessions** : le temps est gardé par ticket et par jour, partagé entre vos sessions ; un même moment
  passé dans deux sessions sur le même ticket n'est compté qu'une fois. Il repart de zéro chaque jour. Limite : deux
  sessions qui comptent sur le même ticket au même instant peuvent encore perdre une mise à jour.
- **Corriger** : ⏸ Pause met le comptage en pause, Reprendre le relance à partir de ce moment, ↺ le remet à zéro.
- **Imputer** : le bouton propose le temps arrondi au quart d'heure (`Imputer 1h 30m`), avec la confirmation habituelle.
  Le temps imputé, par ce bouton ou par la liste « ⏱️ Imputer », est retiré de l'estimation.

C'est une estimation : un temps de réflexion de plus de 10 minutes sans activité n'est pas compté, à vous de
l'ajouter en imputant.

## Mes travaux

La bascule « 🧭 Session │ 📋 Mes travaux » en tête du panneau passe de la session à l'ensemble de vos travaux : vos
MR ouvertes, vos MR récemment mergées, les MR où vous êtes relecteur et vos tickets Jira assignés. Un ticket et ses
MR forment une seule ligne ; une MR sans ticket a sa ligne à elle. La vue ne se charge et ne se rafraîchit que
lorsqu'elle est affichée.

Trois groupes :

- **À commencer** (replié par défaut) : tickets pas encore démarrés, sans MR ouverte (ex. `PROJ-123`).
- **En cours** : tickets démarrés ou MR ouvertes.
- **À clôturer** (replié par défaut) : MR mergées dont le ticket n'est pas encore terminé.

Un clic sur une ligne la rattache à la session et revient à la vue Session. Un ticket sans MR s'y rattache seul :
le contexte affiche « 🎫 ticket seul (aucune MR) », sans reprendre la MR de la branche ; `/mr` seul revient à la
branche.

Chaque travail tient sur une ligne : clé, résumé, état, puis ses boutons en icône, nommés une fois en tête de groupe.
Quatre boutons : ▶ Commencer (en vert) et 🤖 Préparer sur les lignes à commencer, ✔ Clôturer (en vert) et 🤖 Ranger sur
les lignes à clôturer.

| Bouton | Effet |
|---|---|
| ▶ Commencer | passe le ticket à l'état de démarrage (option `startStatus`) et rattache le travail à la session |
| 🤖 Préparer avec Claude | rattache le travail à la session et demande à Claude de le préparer (ex. `ABC-42`) |
| ✔ Clôturer | après confirmation, enchaîne le chemin de clôture (option `closeStatus`) puis retire le ticket et ses MR du contexte ; si une étape échoue, le contexte est gardé et un nouveau « Clôturer » reprend à l'étape en échec |
| 🤖 Ranger avec Claude | demande à Claude de ranger le travail terminé (branches, worktree) |

Les deux boutons 🤖 sont les seules actions qui consomment des tokens : chacun envoie un seul prompt à la session.
Sans Jira configuré, la vue liste les MR seules, avec « Ranger » pour seul bouton.

## Pour les autres mods

Routine prête à tout mod chargé avec lui `$.routine.togglePane()` (ouvre le panneau, ou le ferme quand il est affiché ;
rend `true` s'il est ouvert ensuite) et `$.routine.isPaneShown()`. Sans routine, `$.routine` n'existe pas : appeler
dans un `try`.

## Développement

```bash
claude plugin validate .
claude plugin test .
```

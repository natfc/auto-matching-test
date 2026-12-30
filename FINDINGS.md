# Findings

Classés par gravité en production. Le critère vient du README : un rapprochement erroné est pire que pas de rapprochement, parce qu'il écrit une écriture comptable fausse que le client a peu de chances de remarquer. Les problèmes qui faussent les comptes en silence passent donc avant ceux qui se voient (lenteur, erreurs loggées).

Chiffres mesurés sur la seed, société 900997767 (1200 transactions, 35017 factures). État initial : 508 matches, 114 s.

## 1. Écrasement des rapprochements existants

**Problème** : le job charge toutes les transactions de la société, y compris celles déjà rapprochées, et réécrit leur `matched_invoice_id` sans condition.

**Conséquence** : à chaque exécution, un rapprochement fait à la main par le client (ou corrigé par lui) peut être remplacé par celui du job. Le client perd un travail qu'il avait vérifié, sans aucun signal. C'est le pire cas : l'erreur touche précisément les données jugées fiables.

**Mesure** : invisible sur la seed (la seule transaction déjà rapprochée, e5-1, retombe sur la même facture), mais systématique en production dès qu'un match manuel diffère du choix du job.

**Correction** : ne charger que les transactions avec `matched_invoice_id is null`. Le job devient idempotent : une seconde exécution n'écrit rien.

## 2. Une facture rapprochée de plusieurs transactions

**Problème** : rien n'empêche deux transactions de pointer vers la même facture, ni dans le code (chaque transaction choisit sa facture sans regarder les autres) ni dans le schéma (pas de contrainte d'unicité).

**Conséquence** : une facture comptée comme payée deux fois, et au moins un paiement rattaché à la mauvaise facture. Le second paiement reste sans justificatif réel alors que la comptabilité le croit justifié.

**Mesure** : 13 factures rapprochées de 26 transactions. Trois familles :

- Deux transactions identiques (même libellé, montant, date ; e12 a même le même `remote_id`) : impossible de distinguer deux vrais paiements d'un doublon du flux bancaire.
- Abonnements récurrents proches en dates : chaque transaction prend la facture la plus proche, et deux tombent sur la même.
- Une transaction cite un numéro de facture qui n'est pas retenu (voir point 3) et se rabat sur une facture plausible, déjà prise par sa transaction légitime.

**Correction** :

- Index unique partiel sur `matched_invoice_id` (transactions non supprimées) : filet de sécurité en base, une violation fait échouer tout le lot plutôt que d'écrire un état faux.
- Les factures déjà rapprochées sont exclues des candidates (même condition que l'index).
- Toutes les transactions qui visent la même facture sont écartées et loggées, pas seulement la seconde : en garder une serait arbitraire. Choix prudent assumé ; une partie des abonnements récurrents pourrait être tranchée sans ambiguïté (répartition forcée), à voir avec le produit.

## 3. Mauvaise facture choisie parmi plusieurs candidates

**Problème** : quand plusieurs factures ont le bon montant et une échéance dans la fenêtre, le score les départage mal :

- e2 : deux factures strictement équivalentes, la première est prise au hasard.
- e4 : le libellé est comparé avec `includes`, "sfr" est trouvé dans "sfri" : SFR et SFRI SARL ont le même bonus, SFR gagne parce que plus proche en date.
- e13-2 : numéro de facture vide, `includes("")` est toujours vrai : Qonto reçoit le bonus sans raison et bat Sage.
- Numéro de facture cité dans le libellé ou la référence : il a le même poids que le nom du fournisseur, donc c'est la date qui tranche (Atlassian, Google Cloud) ; et quand la facture citée est hors fenêtre (Orange, paiement en retard), le code se rabat sur une autre facture du même fournisseur.

**Conséquence** : une écriture fausse sur une facture plausible (même montant, souvent même fournisseur), donc encore plus difficile à repérer qu'une erreur grossière.

**Correction** :

- Un numéro de facture cité (référence ou mot entier du libellé) décide : la facture citée si elle est candidate, sinon abstention, jamais de repli. Une facture citée est réservée à la transaction qui la cite.
- Nom du fournisseur comparé en mots entiers ; numéros et noms vides ou NULL ignorés.
- Égalité de score : abstention, avec un log des factures concernées (26 transactions sur la seed). À voir avec le produit : faut-il les remonter au client ?

Au passage, un `supplier_name` NULL faisait planter le scoring (e13-1, transaction sautée) : un nom absent ne donne plus de bonus.

## 4. Données inéligibles rapprochées

**Problème** : aucun filtre sur les données chargées, et une fenêtre de dates mal calculée.

**Conséquence** : chaque cas est une écriture fausse.

- Encaissements (e9) : `Math.abs(amount)` fait rapprocher un paiement client d'une facture fournisseur. 8 matches.
- Factures supprimées (e10) : 12 matches.
- Factures annulées : 29 matches.
- Transactions supprimées : 5 matches.
- Transactions `Pending` : pas encore comptabilisées, leur montant peut changer ou elles peuvent disparaître. 23 matches.
- Factures sans échéance (e6) : exclues seulement par chance (`new Date(null)` vaut 1970).
- Échéance 4 jours avant la transaction (au lieu de 3 au plus) : l'écart de dates est faussé par le fuseau horaire (date de transaction à minuit heure locale, échéance à minuit UTC, puis `Math.floor`). 10 matches. Le même bug fait manquer e7 (à exactement 30 jours), et le résultat dépend du fuseau de la machine.

**Correction** : filtres dans les requêtes SQL de chargement (débits, `Booked`, non supprimés, non rapprochés ; factures non supprimées, non annulées, non payées, avec échéance, non rapprochées). Les règles d'éligibilité sont regroupées dans `repository.ts`. Écart de dates calculé en jours calendaires, testé sur les bornes de la fenêtre et le changement d'heure (`TZ=Europe/Paris` fixé dans vitest).

**Décision : les factures `Paid` sont exclues** (150 matches dans le code d'origine). On ne sait pas qui positionne ce statut ni ce qu'il signifie. Dans le doute, la règle du README s'applique : un débit qui correspond à une facture déjà réglée est aussi probablement un second paiement que son règlement, et un rapprochement erroné coûte plus cher qu'un rapprochement manqué. e8 (Adobe, correspondance parfaite sur une facture `Paid`) n'est donc plus rapproché. Si le produit confirme que `Paid` peut venir du virement qu'on rapproche, c'est une ligne à retirer dans `repository.ts`. Question ouverte aussi : les factures `Pending` (12403), gardées comme candidates.

## 5. Performance

**Problème** : `getCandidates` est appelée dans la boucle des transactions alors qu'elle ne dépend pas de la transaction : les 35017 factures sont rechargées, transférées et parsées 1200 fois (environ 42 millions de lignes). Ce n'est pas un N+1 au sens strict, c'est une requête invariante restée dans la boucle. S'y ajoutent un `UPDATE` par match.

**Conséquence** : 114 s pour une société de taille moyenne, avec un coût en transactions × factures. Avec des milliers de sociétés ou une société plus grosse, le job ne tient plus dans sa fenêtre, charge la base et le réseau, et finit par ne plus rapprocher du tout. Se voit et ne corrompt rien, d'où son rang.

**Correction** : factures chargées une seule fois (114 s → 3,7 s), écritures regroupées en un seul `UPDATE … FROM unnest(...)`. Le job complet tourne en moins d'une seconde.

## Nits

Moins graves, ou latents, mais corrigés quand même.

- **Montants en `real`.** Flottant 32 bits : `HT + TVA === montant` échoue sur des arrondis (e3), et les centimes sont perdus au-delà de 131072 €. Conséquence : des matches manqués. Correction : migration en `bigint` de centimes, exacte ici car tous les montants sont sous 131072 € (en production : nouvelle colonne remplie par lots, ou nouvelle table vérifiée puis renommée, pour ne pas bloquer la table). Effet : 508 → 613 matches.
- **Écritures non atomiques.** Un `UPDATE` par match, sans transaction : un plantage laisse un état partiel, et deux exécutions simultanées peuvent se marcher dessus. Correction : un seul `UPDATE` pour tout le lot, et l'index unique en garde-fou. Reste à faire : un verrou par société (`pg_advisory_xact_lock`).
- **Injection SQL.** Quatre requêtes interpolées. Latente : le seul point d'entrée réaliste, le SIREN, est codé en dur ; les autres valeurs sont des `uuid` protégés par leur type. Devient critique si le SIREN vient un jour d'une API. Correction : requêtes paramétrées.
- **Tests.** Deux tests triviaux, rien sur la logique de matching. Ajout de 34 tests unitaires (pièges de la seed, numéros cités, doublons, bornes, scoring), chacun vérifié en réintroduisant le bug qu'il couvre.

## État actuel

342 matches. Tous les pièges de la seed donnent le résultat attendu. Plus aucune facture rapprochée deux fois, plus aucune transaction sautée sur erreur, job idempotent.

# Note de fin

Pour ce projet, j'ai utilisé l'IA, en particulier Claude Code. L'outil m'a permis de tester mes hypothèses plus rapidement, de chercher des faux positifs efficacement, et de rédiger le boilerplate plus rapidement également.
J'ai néanmoins choisi dans ma démarche de commencer mon exploration sans utiliser l'outil pour produire. Je l'ai utilisé pour comprendre le code, mais j'ai moi-même fait les premières corrections. J'ai trouvé ainsi le problème de performance en premier, et l'ai mesuré. (environ 120 s -> environ 1 s) J'ai également corrigé le problème des montants représentés par des real que j'ai corrigé par des bigint comptant les centimes. J'ai aussi identifié et fait corriger le non-paramétrage des requêtes SQL, pouvant dans un horizon où le SIREN serait transmis par un acteur extérieur représenter un risque.
Ensuite, je suis venu au principal : empêcher les matchings incorrects de se produire. J'ai d'abord figé ce qui était déjà corrigé par des tests de non-régression, chacun vérifié en réintroduisant le bug qu'il couvre, puis j'ai corrigé le reste en TDD (Test Driven Development), pour m'assurer qu'à chaque fois que je colmatais un bug, le fix était pérenne. Les différents bugs sont détaillés ci-dessus. Puisque j'arrivais vers la fin du temps imparti, j'ai choisi d'accélérer mon travail avec l'IA mais à chaque fois de faire les choix les plus prudents possibles. Par exemple, si à deux transactions données on pouvait associer de façon indifférente deux factures, j'ai fait le choix de logger ce choix possible sans faire le choix moi-même. J'estime avoir globalement suivi l'énoncé en préférant ne pas matcher plutôt que matcher avec une incertitude. Il reste des incertitudes que le job accepte encore : je les liste plus bas, avec ce qu'il en coûterait de les écarter. Cela fait qu'au lieu des 508 matchs initiaux, on se retrouve uniquement avec 342 matchs.
Pour continuer ce projet, il faudrait donc mener avec le produit un arbitrage sur :

- le sens des statuts Paid et Pending des factures, et qui les positionne ;
- les cas ambigus laissés sans match (26 égalités, 15 factures visées par plusieurs transactions) : faut-il les remonter au client pour qu'il tranche, ou accepter une règle, par exemple répartir les abonnements récurrents dans l'ordre des dates ?
- la colonne reference : une référence inconnue fait s'abstenir ; faut-il plutôt l'ignorer ?
- combien de matchs justes on accepte de perdre pour écarter un risque d'erreur ?

**Par manque de temps, j'ai volontairement laissé de côté :**

- la possibilité de mettre un verrou par société, pour que deux jobs ne puissent pas s'exécuter simultanément pour une société.
- les tests d'intégration avec Postgres (filtres SQL, idempotence, index unique) : les tests actuels sont uniquement unitaires.
- des matches encore acceptés malgré une incertitude : le gagnant par proximité de date, même avec un seul jour d'écart ; des matches sans aucun indice dans le libellé (montant et fenêtre seuls). Les durcir est cohérent avec l'énoncé, mais je n'ai pas eu le temps de le faire proprement : ne plus départager par la date coûterait 93 matches sur 342 et ferait régresser e13-2, faute d'une identification fiable du fournisseur.

**Ce que je construirais ensuite :**

- un dataset étiqueté qui nous permettrait d'évaluer à chaque changement la performance du filtrage
- créer un système permettant au client de trancher lui-même les ambiguïtés au lieu de simplement les logger

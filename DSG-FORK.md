# DSG-Chatbotx: fork van ChatbotXIO/ChatbotX

Fork voor DigitalStrategyGurus (Unibox/Odaveth). Elke wijziging op upstream is één commit
met prefix `forkpatch(<n>):` op een branch `dsg/v<upstream-versie>`.

## Releases

- Branch `dsg/v1.19.0` vanaf upstream-tag `v1.19.0`.
- Tag `v1.19.0-dsg.<n>` start `release.yml`: quality gate (`ci.yml`), daarna images
  `ghcr.io/digitalstrategygurus/chatbotx-{builder,worker,realtime,mcp,javascript-executor}:1.19.0-dsg.<n>`.
- De VPS bouwt niets; `infra/chatbotx/docker-compose.yml` in dsg-unibox pint de tag.

## Forkpatches

| Nr | Onderwerp | Sinds |
|---|---|---|
| 0 | Publish- en labeler-workflows alleen in upstream (`github.repository`-guard) | dsg.0 |
| 5 | Interne provisioning-API `POST /internal/provisioning/workspaces` (S19 ronde A) | dsg.1 |
| 5b | Tokenherstel voor bestaande workspace (Unibox) | dsg.2 |
| 6 | WhatsApp koppelen namens de eigenaar: code inwisselen en nummer koppelen (S27) | dsg.4 |
| 7 | Inkomende kanaalberichten doorsturen naar Unibox (S20) | dsg.3 |
| 8 | Coexistence-echo’s, wissen/bewerken als markering en berichtstatus naar Unibox | dsg.5 |
| 9 | Lezen via de API stuurt status read naar het kanaal (S31) | dsg.6 |
| 10 | Eén bijlage van één bericht wissen via de publieke API (Odaveth S46) | dsg.8 |
| 11 | Emoji-reacties van patiënt en kliniek naar Unibox (S34) | dsg.9 |
| 12 | Reactie op een nog onbekend bericht toch naar Unibox (S34) | dsg.10 |
| 13 | Contactkaart en locatie als leesbare tekst (S34) | nog niet getagd |

## Forkpatch 5: provisioning-API

Server-naar-server endpoint waarmee Odaveth per kliniek een eigenaar, workspace en
workspace-token aanmaakt.

- Route `apps/builder/src/app/internal/provisioning/workspaces/route.ts` (extern pad
  `/internal/provisioning/workspaces`, alleen `POST`). Auth en body-schema in
  `apps/builder/src/features/provisioning/`. Het eigenlijke werk doet
  `provisioningService.provisionWorkspace` in `packages/business/src/provisioning/service.ts`.
- Auth: `Authorization: Bearer <CHATBOTX_PROVISIONING_SECRET>`; vergelijking constant-time
  op SHA-256-digests. Env ontbreekt, leeg of korter dan 32 tekens: altijd `503
  provisioning_disabled` (fail closed). Verkeerd of ontbrekend geheim: `401`.
- Body `{ownerEmail, ownerName, workspaceName, tokenName, scopes, permission?}`;
  `scopes` is een niet-lege lijst van workspace-tokenscopes of `"all"` (opgeslagen als
  NULL = onbeperkt); `permission` is `full` (standaard) of `read_only`.
- `201 {workspaceId, ownerId, token}`; het token komt één keer terug en wordt nergens
  opgeslagen of gelogd. Bestaat de eigenaar al met een actieve workspace:
  `409 {error, workspaceId}` zonder nieuw token. Twee gelijktijdige aanroepen voor dezelfde
  eigenaar: één krijgt `201`, de andere `409`. Elke respons heeft `Cache-Control: no-store`.
- Geen mail. Het eigenaar-adres ontvangt geen mail, dus de service gaat niet via
  `findOrProvisionRootUser`/`sendAccountCredentials`. De gebruiker krijgt een willekeurig
  wachtwoord van 64 tekens; alleen de hash wordt bewaard, de klaartekst wordt nergens
  teruggegeven of gelogd. `emailVerified` is true, `mustChangePassword` is true (het
  wachtwoord is door niemand gekozen; de vlag raakt alleen sessies, niet het workspace-token).
  SMTP is geen vereiste meer.
- `ownerName` wordt bewaard als naam van de gebruiker. Bestaat de gebruiker al, dan blijft
  zijn naam ongewijzigd.
- Twee commits:
  1. de gebruiker (`userRepository.insertWithCredential`, bestaande functie, eigen transactie);
  2. workspace + eigenaar-lidmaatschap + gebruiksrij + token in één transactie, onder
     dezelfde advisory lock als `workspaceService.ensureFirstForOwner`.

  De gebruiker kan niet in transactie 2: `workspaceService.create` neemt de workspace-seat
  op de globale verbinding (`UserQuota`, foreign key naar de gebruiker), en die ziet een
  nog niet gecommitte gebruiker niet. Eén transactie zou wijzigingen vragen in
  `workspace/service.ts`, `quota-enforcement/service.ts` en `user-quota/service.ts`.
- Bij falen halverwege: na commit 1 blijft een gebruiker zonder workspace achter (geen mail
  verstuurd, wachtwoord onbekend); een nieuwe aanroep vindt hem op e-mail en gaat verder.
  Faalt commit 2, dan is er geen workspace, geen lidmaatschap en geen token, en de seat
  wordt teruggegeven. `500 token_creation_failed` bestaat niet meer.
- Overgenomen van upstreams aanmaakflow: opzoeken in de root-tenant, weigering van
  placeholder-adressen, `userQuotaService.ensureBootstrapPlan`, tenant-resolutie,
  teamleden-quotum, workspace-seat (in community ook de limiet van één workspace),
  één-eigenaar-één-workspace, auditrecord met `SYSTEM_ACTOR` (één record voor workspace en
  token samen, na de commit). Niet overgenomen: de mail met tijdelijk wachtwoord,
  `provisionBootstrapAdmin` en de cloud-job `publishEntitlements` uit de sign-up-hook
  (die laatste twee slaat upstreams admin-flow ook over), en extra leden.
- `/internal` staat in `PUBLIC_ROUTES` (geen sessie-redirect). De route mag nooit via
  Caddy of een ander publiek pad bereikbaar zijn: de reverse proxy weigert `/internal/*`.
  Dat wordt geborgd in dsg-proxy (`sites/inbox-engine.odaveth.caddy`) en in dsg-unibox
  (`infra/chatbotx/docker-compose.yml`; alleen diensten op het interne Docker-netwerk
  `odaveth-provisioning` praten met de builder).
- Vereist op de ChatbotX-VPS: `CHATBOTX_PROVISIONING_SECRET` (≥ 32 tekens) in de env van
  de builder-container. Geen migratie, geen wijziging in de worker.

Geraakte upstream-bestanden (elke regel kan bij een versie-update conflicteren):

| Bestand | Regels |
|---|---|
| `packages/business/src/index.ts` | +1 (export van `./provisioning`) |
| `apps/builder/src/lib/public-routes.ts` | +5 |
| `apps/builder/src/env.ts` | +5 |
| `apps/builder/__tests__/proxy-public-routes.test.ts` | +9 |
| `.env.example` | +7 |

Alleen toevoegingen, geen gewijzigde of verwijderde upstream-regel. `packages/database`
is niet geraakt. De rest van de patch staat in nieuwe bestanden:
`packages/business/src/provisioning/`, `packages/business/__tests__/provisioning-service.test.ts`,
`apps/builder/src/app/internal/`, `apps/builder/src/features/provisioning/` en
`apps/builder/__tests__/internal-provisioning-workspaces-route.test.ts`.

## Forkpatch 5b: tokenherstel voor bestaande workspace

Herstelpad voor Unibox wanneer het eenmalige token uit patch 5 verloren is.

- `POST /internal/provisioning/workspaces/{workspaceId}/tokens`, met dezelfde
  `Authorization: Bearer <CHATBOTX_PROVISIONING_SECRET>` en constant-time auth via
  `provisioning-secret.ts`. Ontbrekend/leeg/geheim korter dan 32 tekens: `503
  {error:"provisioning_disabled"}`; verkeerd of ontbrekend bearer: `401
  {error:"unauthorized"}`.
- Body `{ownerEmail, tokenName, scopes, permission?}` hergebruikt met `.pick()` de
  veldschema's van patch 5: e-mail trim/lowercase, tokennaam 1..100 tekens,
  niet-lege scope-lijst of `"all"` (NULL), `full` (standaard) of `read_only`.
  Workspace-ID is een positief PostgreSQL-bigint in decimale notatie.
- `201 {workspaceId, token}` geeft een nieuw token eenmalig terug; alleen de hash
  wordt opgeslagen. Bestaande tokens blijven geldig. `createToken` bewaakt ook
  hier de bestaande limiet van tien tokens.
- `404 {error:"workspace_not_found"}` voor onbekende, inactieve of verwijderde
  workspace, onbekende root-tenantgebruiker of een gebruiker die geen eigenaar is.
  `workspaceMemberService.findMembership` leest het lidmaatschap en de workspace
  ongecachet; zowel de rol `owner` als `workspace.ownerId` moeten kloppen.
  Alleen lid zijn volstaat niet. Geen kale SQL of nieuwe repository.
- `400` voor ongeldige body/JSON of workspace-ID; overige methoden `405` met
  `Allow: POST`. Elke respons heeft `Cache-Control: no-store`.
- Tokencreatie gebeurt in een transactie; het auditrecord volgt na commit met
  `SYSTEM_ACTOR`. Token, hash en requestbody komen niet in het auditrecord of de
  routelogging. Geen migratie; `packages/database` en worker blijven ongewijzigd.
- Dit endpoint blijft uitsluitend intern, achter dezelfde reverse-proxyblokkade
  als patch 5. Het is uitgezonderd van de publieke workspace-token-API (invariant
  23: API-tokens mogen geen API-tokens uitgeven).

Geraakte upstream-bestanden (uitsluitend toegevoegde regels):

| Bestand | Regels |
|---|---|
| `apps/builder/__tests__/proxy-public-routes.test.ts` | +7 / -0 |

Aanvulling op fork-only patch 5: `packages/business/src/provisioning/service.ts`
(+64 / -0). Nieuwe fork-only bestanden: tokenroute onder
`apps/builder/src/app/internal/provisioning/workspaces/[workspaceId]/tokens/`,
`apps/builder/src/features/provisioning/schema/issue-workspace-token-request.ts`,
`packages/business/__tests__/provisioning-token-service.test.ts` en
`apps/builder/__tests__/internal-provisioning-tokens-route.test.ts`.
Bestaande upstream-regels zijn niet gewijzigd of verwijderd.

## Forkpatch 13: contactkaart en locatie als leesbare tekst (S34)

Een contactkaart of locatie kwam aan als `[contacts]`, `[location]`, `Received contacts` of
`Received location`. De inhoud was daardoor alleen op de gsm te zien.

- **Contactkaart:** `👤 naam, nummer(s), e-mail`, één regel per kaart.
- **Locatie:** `📍 naam, adres` met daaronder een Google Maps-link op de coördinaten.
- **Waar:** berichten van de patiënt, echo's van de klinieksgsm en de geschiedenisimport.
- **Niets leesbaars in de payload:** de oude tekst blijft staan. Andere types houden `[type]`.
- `contentType` en `contentAttributes` blijven gelijk; flows lezen de coördinaten daaruit.
- Bestaande berichten veranderen niet. Geen tabel, geen migratie, geen nieuwe env; Unibox
  hoeft niet mee te wijzigen.
- De vorm van een echo is overgenomen van een inkomend bericht en nog niet met een echte
  echo getest.

Geraakte upstream-bestanden: `integrations/whatsapp/package.json` (export
`./lib/shared-content`), `integrations/whatsapp/src/handlers/message/incomming-message.ts`,
`apps/worker/src/integration/handlers/coexist/whatsapp-history-payload.ts`. Test:
`incoming-message-parsers.test.ts`. Nieuw: `integrations/whatsapp/src/lib/shared-content.ts`,
`shared-content.test.ts`, `whatsapp-forkpatch13-shared-content.test.ts`.

## Forkpatch 12: reactie op een nog onbekend bericht (S34)

Een bericht vanaf de klinieksgsm komt pas na een flush van 60 s in de database. Een snellere
reactie vond haar bericht niet en ging onder forkpatch 11 verloren. Ze gaat nu toch door;
Unibox houdt ze vast tot het bericht binnenkomt, hoogstens 3 uur.

- **Wanneer:** origineel of contact onbekend, voor een reactie van de patiënt en vanaf de
  klinieksgsm. Ook als `findManyBySourceIds` een shardfout opvangt als "niets gevonden".
- **Envelope** `message_reaction` zonder `message.id`, `contact` en `conversation`:
  `message{sourceId}` en `reaction{by, emoji, at}`. Delivery-id
  `reaction:<sha256 van de reactie-wamid>`.
- **Queue-job:** `messageId: null` plus `messageSourceId`; geen bericht laden.
- Een onbekend contact krijgt nog altijd geen activiteitsrij en wordt niet aangemaakt.
- Vraagt Unibox vanaf dsg-unibox 76c0418; een oudere versie antwoordt 400 en de job stopt.
- Geen tabel, geen migratie, geen nieuwe env.

Aangepast: `packages/worker-config/src/queues/webhook/index.ts` en in `apps/worker/src/`:
`integration/handlers/{received-message,whatsapp-reaction}.ts`,
`events/message/handlers/forward-message-event.ts`, `webhook/services/forward-inbound.ts`.
Tests: `received-message`, `inbound-forward`, `whatsapp-forkpatch11-reactions`.

## Forkpatch 11: emoji-reacties naar Unibox (S34)

Een reactie hoort bij het bericht waarop gereageerd werd. ChatbotX geeft ze door en bewaart
ze niet op het origineel; Unibox houdt per bericht en partij de jongste bij. Zelfde queue,
config, ondertekening en retry als forkpatch 7 en 8. Geen migratie, geen nieuwe env.

- **Reactie van de patiënt:** de activiteitsrij ("Reacted" plus emoji) blijft. De job
  `messageReaction` krijgt optioneel `eventId` (wamid van de reactie) en `timestamp`; alleen
  WhatsApp vult ze, andere kanalen gedragen zich als voorheen. Doorsturen gebeurt vóór de
  rij en los van `isNew`: de sleutel van de rij (`<wamid>-reaction-react`) bevat geen
  tijdstip, dus dezelfde emoji na weghalen raakt de oude rij.
- **Reactie vanaf de klinieksgsm** (echo met `type: reaction`): geen `[reaction]`-bericht
  meer, wel hetzelfde event. Zonder `message_id`: alleen de id loggen.
- **Geschiedenis-import:** een reactie geeft geen rij en geen event.
- **Envelope** `message_reaction`: gemeenschappelijke velden van patch 7,
  `message{id,sourceId}` en `reaction{by, emoji, at}`; `by` is `contact` of `business`,
  `emoji: null` betekent weggehaald. Delivery-id
  `<message.id>:reaction:<sha256 van de reactie-wamid>`.
- **Origineel of contact onbekend:** zie forkpatch 12.
- **Bekende grens:** een geschiedenisthread met alleen reacties maakt geen contact aan.
- De emoji is inhoud: hij staat in de queue-job en de envelope, nooit in een logregel.
- De vorm van een echo-reactie (`reaction{message_id, emoji}`) is overgenomen van een
  inkomende reactie en nog niet met een echte echo getest.

Geraakte upstream-bestanden: `integrations/whatsapp/src/handlers/webhook.ts`,
`integrations/whatsapp/package.json` (export `./lib/reaction`),
`packages/worker-config/src/queues/{integration,webhook}/index.ts`, en in
`apps/worker/src/integration/handlers/`: `received-message.ts`,
`coexist/whatsapp-history-payload.ts`, `coexist/whatsapp-flush-reduce.ts`,
`coexist/whatsapp-flush.ts`. Tests: `received-message.test.ts`,
`coexist-whatsapp-flush-bsuid.test.ts`, `system-message-webhook.test.ts`.
Aangepaste fork-only bestanden: `forward-inbound.ts` (webhook-service),
`forward-message-event.ts`, `inbound-forward.test.ts`. Nieuw:
`apps/worker/src/integration/handlers/whatsapp-reaction.ts` en
`apps/worker/__tests__/whatsapp-forkpatch11-reactions.test.ts`.

## Forkpatch 10: één bijlage wissen (Odaveth S46)

Een kliniek in Odaveth kan een bijlage verwijderen zodat ze nergens bij ons bewaard blijft.
Unibox roept dit eindpunt aan; de grafsteen (wie, wanneer, reden) houdt Odaveth bij.

- Route `POST /v1/conversations/{conversationId}/messages/{messageId}/attachments/{attachmentIndex}/wipe`
  (workspace-token, scope `inbox`). Body `{createdAt, wipeId}`: `createdAt` van het bericht
  zoals `messages.list` het geeft, `wipeId` alleen voor de logregel. `attachmentIndex` is de positie in
  `attachments`, vanaf 0.
- `200 {attachmentId, alreadyWiped}`. Onbekend bericht, ander gesprek of index buiten de lijst:
  `404`. Een opslagfout geeft een 5xx; de rij blijft dan ongewijzigd en een herhaling wist opnieuw.
- Werk: `wipeMessageAttachment` in `packages/channel-registry/src/attachment-wipe.ts`, onder
  dezelfde lock per bericht als spiegelen en herstellen (`media-lock.ts`). Eerst de objecten
  (`originPath`, `thumbnailPath`) uit de opslag, daarna de rij: `originPath` wordt
  `failed:wiped` (`WIPED_ORIGIN_PATH`), `thumbnailPath` en `name` leeg, `size` 0, `mimeType`
  blijft. Elk mediapad behandelt `failed:` al als definitief onbeschikbaar: de mediaroute toont
  de placeholder `unavailable.svg`, spiegelen en herstellen stoppen. Idempotent.
- De rij blijft staan zodat de andere bijlagen van het bericht hun positie houden. Daarvoor
  sorteert `queryAttachmentsForMessages` nu op `id` (snowflake, volgt de aanmaak); vroeger
  volgde de volgorde de heap of de gecomprimeerde chunk (`compress_orderby createdAt DESC`).
- Buiten bereik: wat al bij Meta of op de telefoon van de patiënt staat (S46 beslissing 1).

Geraakte upstream-bestanden: `features/messages/api/public.ts`, `features/messages/schema/public.ts`,
`__tests__/messages-public-api.test.ts`, `business/src/media/resolve-media-url.ts`,
`channel-registry/src/media-hydration.ts` (lock-sleutel uit `media-lock.ts`),
`channel-registry/package.json` (export `./attachment-wipe`),
`database/src/repositories/message/message-repository.ts` (`name`, `thumbnailPath` in
`UpdateAttachmentParams`), `sharded-message-repository.ts` (+ test, `orderBy`).
Nieuwe fork-only bestanden: `channel-registry/src/attachment-wipe.ts`, `media-lock.ts`,
`channel-registry/__tests__/attachment-wipe.test.ts`.

## Forkpatch 8: echo's, wissen/bewerken als markering, status per bericht naar Unibox

Uitbreiding op forkpatch 7, via dezelfde webhook-queue, URL, secret, kanaalfilter,
ondertekening, headers, 10 s timeout en retryregels. Geen nieuwe env-variabelen,
tabel, queue of migratie. Dit zijn provider-webhookpaden; de publieke
API/CLI/MCP-surface verandert niet.

- **Coexistence-echo's** (`smb_message_echoes` / `message_echoes`) krijgen
  `contentAttributes.coexistEcho = true`. Alleen door `bulkCreate` daadwerkelijk
  ingevoegde echo-rijen leveren id + createdAt op; conflicten bij herlevering niet.
  Na de import zet de flush `forwardInbound` klaar, ook voor een nieuw contact en
  gesprek, met `inboundForwardJobId` en `INBOUND_FORWARD_JOB_OPTIONS` van patch 7.
  Envelope blijft `message_created`, met `messageType: "outgoing"` en de echo-markering.
  Gewone uitgaande berichten en historische threads gaan niet mee. Er wordt geen
  `message:received` geëmitteerd, dus geen mac-tracking/active-hourly/ads-listeners.
- **Wissen is markeren.** Live `messages[].type = revoke|edit` gaat vóór
  `incomingMessage` naar de afzonderlijke `whatsappMessageMark`-job. Geen nieuwe
  `Received revoke`/`Received edit`-rij; lookup op de oorspronkelijke wamid binnen
  de contact-inbox van deze integratie. Onbekend origineel: alleen ids loggen en klaar.
  Echo-revokes/edits gaan naar dezelfde patchlijsten, met actor `business`.
  History-patches gebruiken dezelfde markering maar mogen niet doorsturen.
- **Gedeelde markering** via `markOriginalMessage` in business en een atomaire,
  gescopeerde repository-UPDATE. Revoke behoudt tekst en bijlagen, schrijft
  `revoked`, `revokedBy` en `revokedAt` (ISO); `deletedAt` blijft onaangeraakt.
  Edit bewaart de vorige tekst in `editHistory: [{text, editedAt}]`, schrijft de
  nieuwe tekst en `edited`/`editedBy`. `coexistEditIds` voorkomt dubbel toevoegen
  bij retry/herlevering. Echo-provenance (actor, tijd, event-id, forward-vlag)
  blijft bewaard wanneer een patch op het origineel moet wachten.
- **Mark-envelopes:** `message_revoked` bevat `message{id,sourceId}` en
  `revoke{by,at}`; delivery-id `<message.id>:revoked`. `message_edited` bevat
  `message{id,sourceId,text,contentAttributes}` en `edit{by,at}`; delivery-id
  `<message.id>:edited:<edit wamid>`. Een lange edit-wamid wordt vervangen door
  een deterministische SHA-256-prefix zodat de header maximaal 100 tekens heeft.
  De edit-job bewaart de teruggegeven tekst/attributen als snapshot.
- **Status per bericht:** ook `sent` wordt gequeued. Na resolutie van de wamid
  volgt `message_status`, met `message{id,sourceId}`, `status` en `statusAt` uit
  Meta's timestamp. Alleen bij `failed`: `error{code}`, nooit fouttekst.
  Delivery-id `<message.id>:status:<status>`; jobId per bericht + status.
  Onbekende wamid: geen forward. `sent` keert terug vóór read/delivered/failed
  side effects; de bestaande verwerking van die drie statussen blijft staan.
- Alle envelopes houden de gemeenschappelijke velden van patch 7. Config wordt
  bij enqueue én aflevering gecontroleerd. HTTP 5xx/408/429 en netwerkfouten
  worden herhaald; overige 4xx zijn `UnrecoverableError`. Logs bevatten alleen
  ids, statuscodes en aantallen. Voltooide jobs blijven zoals in patch 7 24 uur
  beschikbaar voor queue-deduplicatie; Unibox dedupliceert op delivery-id.
- Gerichte Vitest-tests dekken Meta-payloads, nieuw contact, conflict/herlevering,
  history-uitsluiting, gedeelde marks, edit-history-SQL, sent zonder side effects,
  config-gates en `verifyApiSignature` op de envelopes. Geen live Meta/Unibox-
  aflevering of echte shard-database in deze tests. De echo-import en Redis-enqueue
  zijn afzonderlijke commits: een crash ertussen is zonder transactionele outbox
  niet atomair herstelbaar; herimport stuurt bestaande echo-rijen bewust niet opnieuw.

Geraakte upstream-bestanden:

| Bestand | Regels |
|---|---|
| `apps/worker/__tests__/bulk-historical-import.test.ts` | +1 / -0 |
| `apps/worker/__tests__/bulk-import-messages.test.ts` | +35 / -0 |
| `apps/worker/__tests__/coexist-whatsapp-flush-bsuid.test.ts` | +12 / -1 |
| `apps/worker/__tests__/coexist-whatsapp-flush.test.ts` | +33 / -0 |
| `apps/worker/__tests__/coexist-whatsapp-pending-patches.test.ts` | +16 / -13 |
| `apps/worker/__tests__/read-receipts.test.ts` | +61 / -0 |
| `apps/worker/src/integration/handlers/coexist/bulk-historical-import.ts` | +26 / -0 |
| `apps/worker/src/integration/handlers/coexist/whatsapp-flush-patches.ts` | +61 / -49 |
| `apps/worker/src/integration/handlers/coexist/whatsapp-flush.ts` | +7 / -0 |
| `apps/worker/src/integration/handlers/coexist/whatsapp-history-payload.ts` | +70 / -1 |
| `apps/worker/src/integration/handlers/message-status.ts` | +28 / -0 |
| `apps/worker/src/integration/worker.ts` | +5 / -0 |
| `apps/worker/src/webhook/worker.ts` | +1 / -0 |
| `integrations/whatsapp/__tests__/system-message-webhook.test.ts` | +80 / -0 |
| `integrations/whatsapp/src/handlers/webhook.ts` | +42 / -0 |
| `packages/business/package.json` | +1 / -0 |
| `packages/database/src/repositories/message/index.ts` | +1 / -0 |
| `packages/database/src/repositories/message/message-repository.ts` | +17 / -0 |
| `packages/database/src/schema/coexist-sync-run.ts` | +5 / -0 |
| `packages/database/src/sharding/message/repository/sharded-message-repository.ts` | +42 / -0 |
| `packages/worker-config/src/queues/integration/index.ts` | +17 / -0 |
| `packages/worker-config/src/queues/webhook/index.ts` | +27 / -1 |

Aangepaste fork-only bestanden uit patch 7:
`apps/worker/src/webhook/services/forward-inbound.ts` en
`apps/worker/__tests__/inbound-forward.test.ts`.

Nieuwe fork-only bestanden:
`apps/worker/src/events/message/handlers/forward-coexist-echoes.ts`,
`apps/worker/src/events/message/handlers/forward-message-event.ts`,
`apps/worker/src/integration/handlers/whatsapp-message-mark.ts`,
`apps/worker/src/integration/handlers/whatsapp-apply-mark.ts`,
`packages/business/src/message/mark-original.ts`,
`packages/database/src/sharding/message/repository/message-mark.ts` en
`apps/worker/__tests__/whatsapp-forkpatch8-marks.test.ts`.

## Forkpatch 7: inkomende berichten naar Unibox

Een bericht dat een contact op een kanaal stuurt (standaard alleen WhatsApp) gaat binnen
enkele seconden ondertekend naar Unibox, zodat Odaveth het ziet zonder ChatbotX aan te spreken.

- Bron: het interne event `message:received` op de message-eventbus. Doorgestuurd wordt
  alleen `origin: "inbound"` met `messageId` op een toegestaan kanaal; echo's van eigen
  verzendingen en delivery-statusevents vallen weg. Reacties op posts (`Message.type` ≠
  `message`) en uitgaande berichten slaat de job over. Kanaal `api` nooit (lus met de
  bestaande callback). WhatsApp-emoji-reacties en Coexistence-echo's
  (`smb_message_echoes`) vuren geen `message:received` en gaan dus niet mee.
- Listener `inbound-forward` (`apps/worker/src/events/message/handlers/forward-inbound.ts`)
  filtert en zet één job `forwardInbound` op de bestaande `webhook`-queue; hij gooit
  nooit. Geen HTTP in de listener: de message-eventbus draait alle listeners van een batch
  samen en zonder selectieve retry, dus een trage listener zou de batch (en bij timeout
  alle listeners opnieuw) ophouden.
- Job (`apps/worker/src/webhook/services/forward-inbound.ts`): laadt het bericht via
  `messageService.findByIdWithUrls` (bijlagen met presigned URL's) en het contactkanaal,
  bouwt de envelope en POST met 10 s timeout. jobId `chatbotx-inbound-<messageId>` (dedup;
  voltooide job 24 u bewaard), 5 pogingen, exponentiële backoff vanaf 10 s. 5xx, 408, 429
  en netwerkfouten: retry. Andere 4xx: `UnrecoverableError`, geen retry.
- Envelope: vorm van de API-kanaal-callback (`event: "message_created"`, `timestamp`,
  `contact{id,sourceId}`, `conversation{id}`, `message{id,sourceId,text,messageType,
  contentType,attachments,contentAttributes,createdAt}`) plus `workspaceId`, `channel`,
  `inboxId`. Headers `X-ChatbotX-Signature: sha256=<hex>` (HMAC-SHA256 over
  `<timestamp>.<body>`, `signApiPayload`), `X-ChatbotX-Timestamp` (unix seconden),
  `X-ChatbotX-Delivery: <message.id>` (stabiel per bericht, dedupbaar).
- Config in de worker-container: `CHATBOTX_INBOUND_FORWARD_URL` (http/https),
  `CHATBOTX_INBOUND_FORWARD_SECRET` (≥ 32 tekens), `CHATBOTX_INBOUND_FORWARD_CHANNELS`
  (komma's, standaard `whatsapp`). Ontbreekt of ongeldig: niets doorsturen, één logregel
  bij de start van de webhook-worker. De URL komt van de beheerder, niet van een tenant;
  daarom geen `assertPublicUrl` (Unibox mag op het interne netwerk staan).
- Logs bevatten alleen ids en statuscodes, nooit tekst, telefoonnummers of het geheim.
- Geen migratie, geen nieuwe queue of tabel; de bestaande API-kanaal-callback en patch 5
  zijn niet geraakt.

Geraakte upstream-bestanden (uitsluitend toegevoegde regels, behalve de typeregel):

| Bestand | Regels |
|---|---|
| `packages/worker-config/src/queues/webhook/index.ts` | +18 / -1 (`WebhookJobData` wordt een union) |
| `apps/worker/src/events/message/listener.ts` | +7 |
| `apps/worker/src/webhook/worker.ts` | +8 |
| `apps/worker/src/env.ts` | +8 |
| `integrations/api/package.json` | +1 (export `./lib/signature`) |
| `.env.example` | +8 |

Nieuwe fork-only bestanden: `apps/worker/src/events/message/handlers/forward-inbound.ts`,
`.../forward-inbound-config.ts`, `apps/worker/src/webhook/services/forward-inbound.ts` en
`apps/worker/__tests__/inbound-forward.test.ts`.

## Forkpatch 6: WhatsApp koppelen namens de eigenaar (S27)

Een praktijk doorloopt Embedded Signup in de browser van een afnemer (Odaveth). Unibox
koppelt daarna het nummer aan de workspace van die praktijk, zonder ChatbotX-sessie.

- **6a** `POST /internal/provisioning/workspaces/{workspaceId}/whatsapp/exchange`,
  body `{code}`. Wisselt de code van de popup in met de platform-credential van de
  eigenaar, **zonder `redirect_uri`** (een code uit de JS-SDK-popup krijgt er geen; zie
  `integrations/whatsapp/src/api/auth.ts`). `200 {accessToken}`. De code leeft 30 s, dus
  de route doet niets anders en bewaart niets. `404 workspace_not_found`, `503
  whatsapp_credential_missing`, `422 code_exchange_rejected` (4xx van Meta), `502
  meta_unavailable`.
- **6b** `POST /internal/provisioning/workspaces/{workspaceId}/whatsapp/connect`, body
  `{accessToken, wabaId, phoneNumberId, businessId, coexistence?}`. Roept
  `connectWhatsappNumber` aan met de eigenaar van de workspace als `userId`. In een
  niet-cloud-editie geeft `resolvePlatformOwnerId` die gebruiker terug en is de eigenaar
  een echt lid, dus alle bestaande controles gelden ongewijzigd. Met een expliciet
  `phoneNumberId` slaat de fork de keuzesessie over. `coexistence: true` wordt de
  bestaande intentie `connectExisting`.
  - Idempotent per nummer: de fork meldt elk gekoppeld nummer als `duplicated`; 6b zoekt
    het dan op in deze workspace en antwoordt `200` met `alreadyConnected: true`, of `409
    phone_number_in_other_workspace`.
  - `422 connect_rejected` = stoppen (de praktijk moet opnieuw beginnen); `502
    connect_failed` = later opnieuw proberen met hetzelfde token.
- Auth, `Cache-Control: no-store`, `405` en het niet-loggen van bodies zijn gelijk aan
  patch 5b. Geen migratie.
- Credit line: de fork deelt die alleen als de platform-credential een Business ID heeft
  (`connect-number.ts`, `setupOAuthResources`). DSG is tech provider en deelt geen
  credit line: **laat Business ID in de platform-credential leeg.** De praktijk betaalt
  Meta zelf.

Geraakte upstream-bestanden (uitsluitend toegevoegde regels):

| Bestand | Regels |
|---|---|
| `packages/database/src/repositories/integration-whatsapp/repository.ts` | +23 / -0 |
| `packages/business/src/integration-whatsapp/service.ts` | +8 / -0 |
| `apps/builder/__tests__/proxy-public-routes.test.ts` | +10 / -0 |

Nieuwe fork-only bestanden: de routes onder
`apps/builder/src/app/internal/provisioning/workspaces/[workspaceId]/whatsapp/`,
`apps/builder/src/features/provisioning/lib/whatsapp-connect.ts`,
`apps/builder/src/features/provisioning/schema/whatsapp-requests.ts`,
`apps/builder/__tests__/internal-provisioning-whatsapp-routes.test.ts` en
`apps/builder/__tests__/internal-provisioning-whatsapp-lib.test.ts`.

## Upstream bijwerken

`git fetch upstream --tags`, nieuwe branch `dsg/v<nieuw>` vanaf de upstream-tag, forkpatches
cherry-picken in volgorde, tag `v<nieuw>-dsg.0`.

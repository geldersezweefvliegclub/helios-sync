# helios-sync

Achtergronddienst (NestJS) die de gegevens van Helios.js doorgeeft aan andere systemen: Google Workspace, e-Boekhouden en
het fotoboek. Daarnaast haalt hij Flarm codes op voor de vliegtuigen in Helios.

De volledige beschrijving staat in de [handleiding van Helios.js, 10.1](https://geldersezweefvliegclub.github.io/Helios.js/350-sync.html).

## Wat doet helios-sync

| Onderdeel | Richting | Wanneer |
|---|---|---|
| Google Workspace: accounts (leden, donateurs, DDWV'ers en starttoren), groepen, licenties en profielfoto | Helios → Google | Bij iedere wijziging van een lid, en iedere nacht |
| Leden in e-Boekhouden | Helios → e-Boekhouden | Bij iedere wijziging van een lid, en iedere nacht |
| Facturen (contributie en DDWV), met het factuurnummer terug naar Helios | Helios → e-Boekhouden → Helios | Bij ieder factuurbericht op MQTT |
| Fotoboek (Immich): gebruikers en gedeelde albums | Helios → Immich | Bij iedere wijziging van een lid, en iedere nacht |
| Flarm code van vliegtuigen uit de database van Glidernet | Glidernet → Helios | Iedere nacht |

Wijzigingen komen direct binnen via MQTT. De nachtelijke synchronisatie vangt op wat er gemist is, bijvoorbeeld tijdens een
herstart. Zonder MQTT werkt alleen de nachtelijke synchronisatie en worden facturen niet verwerkt.

## Beginnen: de ontwikkelomgeving

**Nodig:** Git, Node.js 24 en een werkende Helios.js op je eigen computer, met de database en de MQTT broker in Docker. Hoe je
die opzet staat in de handleiding: [ontwikkelomgeving (3)](https://geldersezweefvliegclub.github.io/Helios.js/030-ontwikkelen.html) en [Helios.js starten (5)](https://geldersezweefvliegclub.github.io/Helios.js/050-starten.html).

1. **Haal de code op en installeer:**

   ```bash
   git clone https://github.com/geldersezweefvliegclub/helios-sync.git
   cd helios-sync
   npm install
   ```
2. **Maak een account voor de koppeling** in je eigen Helios: een lid met de inlognaam `helios-sync` en het lidtype
   *Systeem account*. Een wachtwoord is niet nodig.
3. **Maak een sleutel.** Lokaal draait Helios.js niet in Docker, dus voer dit uit in de map van **Helios.js**:

   ```bash
   (umask 077; npm run -s sleutel -- maak helios-sync "mijn computer" > ../helios-sync/helios-sleutel.pem)
   ```

   De `-s` is nodig, anders komt er ook tekst van npm in het bestand. Gebruik op Windows Git Bash, want PowerShell kan het
   bestand in een andere tekencodering opslaan.
4. **Maak de instellingen.** Kopieer `.env.example` naar `.env` en pas minimaal dit aan:

   ```ini
   HELIOS_URL=http://localhost:3000/
   HELIOS_USERNAME=helios-sync
   HELIOS_SLEUTEL_PATH=./helios-sleutel.pem
   MQTT_BROKER_URL=mqtt://localhost:1883
   GOOGLE_ADMIN_EMAIL=noreply@example.org
   GOOGLE_DOMAIN=
   EB_ACCESS_TOKEN=
   IMMICH_USERNAME=
   IMMICH_PASSWORD=
   GOOGLE_CREDENTIALS_PATH=./google-sa.json
   PORT=3010
   ```

   Helios.js gebruikt zelf poort 3000. Geef de koppeling daarom een andere poort, hier 3010.
5. **Google service account** (voor de foutmails en de Google accounts): zet de JSON sleutel op de plek van
   `GOOGLE_CREDENTIALS_PATH`. Die krijg je van de beheerder van Google Workspace.
6. **Start de applicatie.** Die herstart vanzelf na een wijziging in de code:

   ```bash
   npm run start:dev
   ```
7. **Controleer.** In het logbestand staat `Ingelogd bij Helios` (met `LOGGER_FILE_DIR` en `LOGGER_FILE_LEVEL=verbose`), en
   [http://localhost:3010/Health](http://localhost:3010/Health) geeft HTTP 200. Lukt het inloggen niet, dan is dat 503 en staat de
   reden in de log van Helios.js.

> **Let op.** `NODE_ENV=development` houdt alleen de e-mail tegen. De synchronisatie zelf werkt in **iedere** omgeving op de echte
> systemen. Laat bij het ontwikkelen `GOOGLE_DOMAIN`, `EB_ACCESS_TOKEN`, `IMMICH_USERNAME` en `IMMICH_PASSWORD` leeg: met de
> testdata uit je eigen database zou je anders echte accounts, relaties en facturen wijzigen.

Testen en bouwen:

```bash
npm test
npm run build
```

## Inloggen met een sleutel

helios-sync logt bij Helios.js in met een **privésleutel**, niet met een wachtwoord (`private_key_jwt`, zie de
[handleiding, 10.0](https://geldersezweefvliegclub.github.io/Helios.js/345-koppelingen-sleutel.html)).

- **Hoe het werkt.** De koppeling ondertekent met zijn privésleutel een verklaring die een minuut geldig is. Helios.js
  controleert die met de publieke sleutel en geeft een access token van 15 minuten. Iedere 10 minuten, en na een 401, logt de
  koppeling opnieuw in.
- **Waarom.** De sleutel zelf gaat nooit over het netwerk en Helios.js bewaart alleen de publieke helft. Een gelekte sleutel
  trek je in zonder dat de andere koppelingen er last van hebben.
- **Eén sleutel per koppeling.** De sleutel hoort bij het account in `HELIOS_USERNAME`, met het lidtype *Systeem account*.
  Gebruik per omgeving (ontwikkeling, test, productie) een andere sleutel.

**Maken**, op de server van Helios.js. De container heet hier `helios`, in het compose voorbeeld van de handleiding `dev-helios`:

```bash
(umask 077; docker exec helios sleutel maak helios-sync "omschrijving" > helios-sleutel.pem)
```

Helios.js toont de privésleutel één keer en bewaart hem niet. Door `>` komt hij in een bestand op de server, niet in de
container. Zet de plek van dat bestand in `HELIOS_SLEUTEL_PATH`.

**Bekijken, vervangen en intrekken:**

```bash
docker exec helios sleutel lijst                       # eerst de ingetrokken, daarna de actieve sleutels
docker exec helios sleutel intrekken <kenmerk>         # werkt direct
docker exec helios sleutel opruimen                    # alle ingetrokken sleutels definitief verwijderen
```

Een account mag twee actieve sleutels hebben, zodat je kunt vervangen zonder onderbreking: maak een nieuwe, zet die op de plek
van de oude en trek daarna de oude in.

> Zet de privésleutel nooit in git, in een image, in een e-mail of in een chat. `*.pem` staat in `.gitignore` en `.dockerignore`.

## Docker

De image `gezc/helios_sync:latest` staat op Docker Hub en wordt bij iedere push gebouwd. Voorbeeld van een `docker-compose.yml`:

```yaml
services:
  helios-sync:
    image: gezc/helios_sync:latest
    container_name: helios-sync
    restart: unless-stopped
    env_file: .env                 # de overige instellingen, zie .env.example
    environment:
      HELIOS_URL: "http://helios:3000/"
      HELIOS_USERNAME: "helios-sync"
      HELIOS_SLEUTEL_PATH: "/data/helios-sleutel.pem"
      GOOGLE_CREDENTIALS_PATH: "/data/google-sa.json"
      MQTT_BROKER_URL: "mqtt://mosquitto:1883"
      INSTANCE: "Productie"
      MAIL_LOG_DIR: "/data/mail-log"
    volumes:
      - ./helios-sleutel.pem:/data/helios-sleutel.pem:ro
      - ./google-sa.json:/data/google-sa.json:ro
      - ./mail-log:/data/mail-log
    networks: [backend]

networks:
  backend:                         # hierin draaien Helios.js en de MQTT broker
    external: true
```

- **Eerst de bestanden, dan starten.** Maak `helios-sleutel.pem`, `google-sa.json` en `.env` voordat je
  de container start. Bestaat een bestand niet, dan maakt Docker op die plek een lege map en werkt de koppeling niet. Hoe je dat
  herstelt staat in de [handleiding, 10.0.8](https://geldersezweefvliegclub.github.io/Helios.js/345-koppelingen-sleutel.html#overstappen).
- **Instellingen.** Begin op de server met een nieuwe kopie van `.env.example`, niet met de `.env` van je eigen computer.
- **E-mail.** In `.env.example` staat `NODE_ENV=development`: mail wordt dan niet verstuurd maar opgeslagen in `mail-log`. Zet voor
  productie `NODE_ENV=production`.
- **Namen.** `helios`, `mosquitto` en de netwerken zijn voorbeelden: gebruik de namen van je eigen installatie.
- **Controle.** `docker ps` toont `healthy` zodra de koppeling is ingelogd.

```bash
docker compose up -d
docker logs -f helios-sync
```

Een cron job met de hand starten:

```bash
docker exec helios-sync cron list                 # alle jobs
docker exec helios-sync cron run google
```

Een compleet voorbeeld met de database, Helios.js en alle koppelingen staat in de
[handleiding, 2.5](https://geldersezweefvliegclub.github.io/Helios.js/020-beginnen.html#compose). Zelf een image bouwen: `docker build -t helios-sync .`

## Projectstructuur

- `src/google`: Google Workspace accounts, groepen, licenties en foutmails. Licenties alleen als `GOOGLE_LICENTIE_SKU` gezet is
  (scope `apps.licensing`, zie `.env.example`). Leden en donateurs komen in de organisatie-eenheid
  `/Leden`, DDWV vliegers in `/DDWV`; die moeten al bestaan. Instructeurs, lieristen, lieristen in opleiding en startleiders
  komen op basis van hun rol in de Google groepen `Instructeurs`, `Lieristen`, `Lieristen in opleiding` en `Startleiders`
  (de naam van de groep, niet het adres), en gaan eruit als de rol vervalt. Ook die groepen moeten al bestaan.
- `src/e-boekhouden`: leden en facturen in e-Boekhouden.
- `src/fotoboek`: gebruikers en albums in Immich.
- `src/glidernet`: Flarm codes ophalen.
- `src/helios`: toegang tot de API van Helios.js, met het inloggen in `apiservice/login.service.ts`.
- `src/mqtt`: berichten van Helios.js, de heartbeat en `GET /Health`.
- `src/cron`: cron jobs, ook met de hand te starten. Gebruik `@Cronjob` in plaats van `@Cron`.

Alle instellingen staan met uitleg in `.env.example`.

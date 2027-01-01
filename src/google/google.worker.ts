import {Injectable, Logger} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import { Cronjob } from '../cron/cronjob';
import {HeliosMqttEvent, MQTT_LEDEN} from '../mqtt/mqtt.events';
import {LidRecord} from '../helios/helios.leden';
import {ErrorMailService} from '../common/error-mail.service';
import {avatarMarker, externId, GoogleAccount, GoogleAccountGegevens, GoogleAccountService} from './google.account.service';
import {GOOGLE_BEHEERDE_GROEPEN, GOOGLE_LIDTYPE_GROEP, GOOGLE_LIDTYPE_ORG_UNIT, GOOGLE_ROL_GROEPEN, heeftGoogleLidtype} from './google.lidtypes';
import {HeliosLidTypes, Rol} from '../helios/helios.types';
import {TOEVOEGEN, AANPASSEN, VERWIJDERD, HERSTEL, ELIMINEER} from '../mqtt/mqtt.types';
import {LoginService} from '../helios/apiservice/login.service';
import {LedenService} from '../helios/apiservice/leden.service';
import {downloadAvatar} from '../helios/helios.avatar';

const CRON_EXPRESSION = process.env.CRON_GOOGLE_BULKSYNC || '5 3 * * *';
const CRON_TIMEZONE   = process.env.TZ || 'Europe/Amsterdam';

// Vangnet: vindt de opruimronde meer weesaccounts dan dit, dan wordt er niets verwijderd en volgt een mail.
// Beschermt tegen een lege of onvolledige ledenlijst uit Helios die anders alle accounts zou wissen.
const MAX_WEES_ACCOUNTS = Number(process.env.GOOGLE_MAX_WEES_ACCOUNTS ?? 10);

// Zo vaak kijken of Google een nieuw account automatisch een licentie gegeven heeft, zie syncLicentie
const LICENTIE_POGINGEN = 6;

/**
 * Houdt Google Workspace accounts in sync met de ledenadministratie in Helios.
 *
 * Luistert naar MQTT events op de leden tabel en zorgt per lid dat:
 *  - leden met recht op een account, ook echt een account hebben,
 *  - naam en herstel e-mailadres overeenkomen met Helios,
 *  - het account in de groep van het lidtype zit (leden / donateurs),
 *  - het account in de groepen van zijn rollen zit (bv. Instructeurs), en niet in die van andere rollen,
 *  - het account in de organisatie-eenheid (OU) van het lidtype staat: Leden (ook donateurs) of DDWV,
 *  - het account een Workspace licentie heeft als GOOGLE_LICENTIE aan staat, en anders niet,
 *  - de profielfoto overeenkomt met de avatar (AVATAR) in Helios,
 *  - het account verwijderd wordt zodra het lid zijn lidmaatschap heeft beëindigd.
 *
 * De gebruikersnaam van het Google account komt uit het GMAIL veld van het lid.
 */
@Injectable()
export class GoogleWorker
{
   private readonly logger = new Logger(GoogleWorker.name);
   private readonly licentieWachttijd: number = 5000;   // ms tussen de pogingen

   /**
    * Wachtrij per lid: lid.ID → Promise van de laatst ingeplande sync voor dat lid.
    *
    * Waarom: MQTT events komen asynchroon binnen en NestJS roept de handler voor elk event direct
    * aan, ook als de vorige nog bezig is. Als een lid twee keer snel achter elkaar wordt opgeslagen,
    * zouden twee syncs tegelijk lopen. Beide zien dan "geen account" en proberen het allebei aan
    * te maken, of een hernoeming en een groepswijziging lopen door elkaar heen.
    *
    * Hoe: in plaats van een echte queue gebruiken we een keten van Promises. Elk nieuw event
    * hangt zich met `.then()` achter de Promise die in de Map staat, en zet daarna zijn eigen
    * Promise in de Map. Zo start een sync pas als de vorige voor hetzelfde lid klaar is.
    *
    * Voorbeeld, drie events voor lid 42 vlak na elkaar:
    *
    *    event A:  Map leeg              → A start direct          Map = {42: A}
    *    event B:  Map heeft A           → B = A.then(sync B)      Map = {42: B}
    *    event C:  Map heeft B           → C = B.then(sync C)      Map = {42: C}
    *
    *    A klaar → B start → B klaar → C start → C klaar
    *
    * Als A klaar is staat er B in de Map (niet A), dus A ruimt niets op. Alleen C, de laatste
    * in de keten, ziet zichzelf nog in de Map staan en verwijdert de entry. De Map blijft dus
    * klein: er staan alleen leden in waarvoor op dit moment een sync loopt of wacht.
    *
    * Events voor verschillende leden hebben elk hun eigen keten en lopen gewoon parallel.
    */
   private readonly wachtrijPerLid = new Map<number, Promise<void>>();

   constructor(
      private readonly accountService: GoogleAccountService,
      private readonly errorMailService: ErrorMailService,
      private readonly loginService: LoginService,
      private readonly ledenService: LedenService,
   )
   {
      this.logger.log(`${GoogleWorker.name}: Cron expressie: ${CRON_EXPRESSION} (${CRON_TIMEZONE})`);
   }

   // ---------------------------------------------------------------------------
   // Event handler
   // ---------------------------------------------------------------------------

   /**
    * Wordt aangeroepen bij elk toevoegen / wijzigen / verwijderen van een lid in Helios.
    * Events voor hetzelfde lid worden geserialiseerd zodat twee syncs elkaar niet in de weg
    * zitten (bv. twee keer een account aanmaken). Events voor verschillende leden lopen parallel.
    */
   @OnEvent(MQTT_LEDEN, {async: true})
   async onLidGewijzigd(event: HeliosMqttEvent): Promise<void>
   {
      if (!this.accountService.isGeconfigureerd())
      {
         this.logger.verbose('GOOGLE_DOMAIN is niet geconfigureerd, overslaan');
         return;
      }

      // Het event bevat de nieuwe toestand van het lid (resultaat) en de oude toestand (voor).
      // Bij verwijderen is er geen resultaat; dan gebruiken we de oude toestand om te bepalen
      // welk account weg moet. 'voor' is nodig om een gewijzigde gebruikersnaam (GMAIL) te herkennen.
      const lid = (event.resultaat ?? event.voor) as unknown as LidRecord | null;
      const voor = event.voor as unknown as LidRecord | null;
      if (!lid) return;

      // Inplannen in de wachtrij van dit lid (zie uitleg bij wachtrijPerLid).
      // - Loopt er niets voor dit lid, dan is 'vorige' een al afgeronde Promise en start de sync direct.
      // - Loopt er wel iets, dan start deze sync pas als die klaar is.
      // verwerkEvent vangt zelf alle fouten af en geeft dus nooit een rejected Promise terug.
      // Dat is belangrijk: een rejected Promise zou de .then() van alle volgende events overslaan.
      await this.inWachtrij(lid.ID, () => this.verwerkEvent(event.type, lid, voor));
   }

   /**
    * Zet een taak in de wachtrij van een lid (zie uitleg bij wachtrijPerLid) en wacht tot hij klaar is.
    * De taak mag nooit een rejected Promise teruggeven, anders worden volgende taken overgeslagen.
    */
   private async inWachtrij(lidId: number, taak: () => Promise<void>): Promise<void>
   {
      const vorige = this.wachtrijPerLid.get(lidId) ?? Promise.resolve();
      const huidige = vorige.then(taak);
      this.wachtrijPerLid.set(lidId, huidige);

      try
      {
         // Wachten tot deze sync klaar is (en dus ook alle eerdere voor dit lid)
         await huidige;
      }
      finally
      {
         // Opruimen, maar alleen als wij nog de laatste in de keten zijn. Is er intussen een
         // nieuwer event achter ons gehangen, dan staat dat in de Map en ruimt dat later zelf op.
         if (this.wachtrijPerLid.get(lidId) === huidige)
         {
            this.wachtrijPerLid.delete(lidId);
         }
      }
   }

   // ---------------------------------------------------------------------------
   // Scheduled bulk check
   // ---------------------------------------------------------------------------

   /**
    * Controleert periodiek alle leden in Helios en brengt hun Google account in de gewenste
    * toestand. Vangt gemiste MQTT events op (bv. tijdens een herstart of storing).
    */
   @Cronjob({
    naam: 'google',
    schema: CRON_EXPRESSION,
    omschrijving: 'Google accounts van alle leden bijwerken'
  }, CRON_TIMEZONE)
   async runBulkSync(): Promise<void>
   {
      if (!this.accountService.isGeconfigureerd())
      {
         this.logger.verbose('GOOGLE_DOMAIN is niet geconfigureerd, bulk sync overslaan');
         return;
      }

      this.logger.log('Start Google bulk sync van alle Helios leden');

      let leden: LidRecord[];
      let actief: LidRecord[];
      try
      {
         await this.loginService.zorgVoorSessie();
         actief = await this.ledenService.getLeden(false);
         const verwijderd = await this.ledenService.getLeden(true);

         // Een verwijderd lid mag alleen meedoen als zijn gebruikersnaam niet (meer) door een actief
         // lid gebruikt wordt, anders zou het account van het actieve lid verwijderd worden
         const actieveNamen = new Set(actief.map((l) => this.gebruikersnaam(l)).filter(Boolean));
         leden = actief.concat(verwijderd.filter((l) => !actieveNamen.has(this.gebruikersnaam(l))));
      }
      catch (err)
      {
         this.logger.error(`Ophalen Helios leden mislukt: ${err}`);
         await this.errorMailService.sendSyncError('Google bulk sync: ophalen Helios leden mislukt', err);
         return;
      }

      const teSyncen = leden.filter((l) => !!this.gebruikersnaam(l));
      this.logger.verbose(`${leden.length} leden opgehaald, ${teSyncen.length} met Google gebruikersnaam`);

      let ok = 0;
      let mislukt = 0;
      const meldingen = new Set<string>();      // Set: een ontbrekende groep maar één keer melden

      for (const lid of teSyncen)
      {
         // Via de wachtrij van het lid, zodat de bulk sync niet botst met een gelijktijdig MQTT event
         await this.inWachtrij(lid.ID, async () =>
         {
            try
            {
               for (const melding of await this.syncLid(AANPASSEN, lid, null)) meldingen.add(melding);
               ok++;
            }
            catch (err)
            {
               mislukt++;
               this.logger.error(`Google bulk sync mislukt voor ${lid.NAAM} (${lid.INLOGNAAM}): ${err}`);
               await this.errorMailService.sendSyncError(`Google bulk sync mislukt voor ${lid.NAAM} (${lid.INLOGNAAM})`, err);
            }
         });
         // Rustig aan richting de Directory API (quota per minuut)
         await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      this.logger.log(`Google bulk sync gereed: ${ok} ok, ${mislukt} mislukt, ${meldingen.size} meldingen over groepen of licenties`);
      if (meldingen.size > 0)
      {
         await this.errorMailService.sendSyncError(`Google bulk sync: ${meldingen.size} meldingen over groepen of licenties`, [...meldingen].join('\n'));
      }

      // Alleen opruimen als alle leden goed gesynchroniseerd zijn; anders is het beeld mogelijk onvolledig
      if (mislukt > 0)
      {
         this.logger.warn('Opruimen weesaccounts overgeslagen omdat de bulk sync fouten had');
         return;
      }

      try
      {
         // zorg dat accounts van leden die in Helios verwijderd zijn (of niet meer bestaan) verwijderd worden
         await this.ruimVerwijderdeLedenOp(actief);
      }
      catch (err)
      {
         this.logger.error(`Opruimen accounts van verwijderde leden mislukt: ${err}`);
         await this.errorMailService.sendSyncError('Google bulk sync: opruimen accounts van verwijderde leden mislukt', err);
      }

      try
      {
         // zorg dat accounts die bij geen enkel actief lid horen verwijderd worden (bv. lid definitief verwijderd terwijl helios-sync niet draaide)
         await this.ruimWeesAccountsOp(actief);
      }
      catch (err)
      {
         this.logger.error(`Opruimen weesaccounts mislukt: ${err}`);
         await this.errorMailService.sendSyncError('Google bulk sync: opruimen weesaccounts mislukt', err);
      }
   }

   /**
    * Verwijdert accounts die in een beheerde groep (leden / donateurs) zitten, maar bij geen enkel
    * actief Helios lid met recht op een account horen. Bijvoorbeeld een lid dat in Helios definitief
    * verwijderd is terwijl helios-sync niet draaide, of een GMAIL die gewijzigd werd zonder MQTT event.
    *
    * Veiligheid:
    *  - alleen gebruikers uit GOOGLE_DOMAIN, geen geneste groepen of externe adressen,
    *  - Workspace beheerders worden nooit verwijderd,
    *  - bij een lege ledenlijst of meer dan MAX_WEES_ACCOUNTS wezen wordt niets verwijderd.
    */
   private async ruimWeesAccountsOp(actief: LidRecord[]): Promise<void>
   {
      if (actief.length === 0)
      {
         this.logger.warn('Geen actieve leden uit Helios ontvangen, opruimen weesaccounts overgeslagen');
         return;
      }

      // Adressen van alle accounts die er volgens Helios horen te zijn
      const gewenst = new Set<string>();
      for (const lid of actief)
      {
         const naam = this.gebruikersnaam(lid);
         if (naam && !lid.VERWIJDERD && heeftGoogleLidtype(lid.LIDTYPE_ID))
         {
            gewenst.add(this.accountService.emailAdres(naam));
         }
      }

      // Zonder één enkele gebruikersnaam is elk account een wees. Dat gebeurt als de Helios api geen GMAIL
      // teruggeeft (de php backend kent het veld niet), dan liever niets doen dan alles verwijderen.
      if (gewenst.size === 0)
      {
         this.logger.warn('Geen enkel actief lid met GMAIL uit Helios ontvangen, opruimen weesaccounts overgeslagen');
         return;
      }

      // Alle gebruikers in de beheerde groepen verzamelen
      const domein = '@' + this.accountService.emailAdres('x').split('@')[1];
      const inGroepen = new Set<string>();
      for (const groep of GOOGLE_BEHEERDE_GROEPEN)
      {
         for (const lidmaatschap of await this.accountService.getGroepLeden(groep))
         {
            if (lidmaatschap.type === 'USER' && lidmaatschap.email.endsWith(domein))
            {
               inGroepen.add(lidmaatschap.email);
            }
         }
      }

      const wezen = [...inGroepen].filter((email) => !gewenst.has(email));
      this.logger.log(`Weesaccounts: ${wezen.length} gevonden (${inGroepen.size} in beheerde groepen, ${gewenst.size} verwacht)`);

      if (wezen.length === 0) return;

      if (wezen.length > MAX_WEES_ACCOUNTS)
      {
         const melding = `${wezen.length} weesaccounts gevonden, meer dan het maximum van ${MAX_WEES_ACCOUNTS}. ` +
            `Er is niets verwijderd. Controleer handmatig:\n${wezen.join('\n')}`;
         this.logger.warn(melding);
         await this.errorMailService.sendSyncError('Google bulk sync: te veel weesaccounts, niets verwijderd', melding);
         return;
      }

      for (const email of wezen)
      {
         const gebruikersnaam = email.split('@')[0];
         try
         {
            const account = await this.accountService.getGoogleAccount(gebruikersnaam);
            if (!account) continue;
            if (account.isAdmin || account.isDelegatedAdmin)
            {
               this.logger.warn(`Weesaccount ${email} is Workspace beheerder, niet verwijderd`);
               continue;
            }
            this.logger.log(`Weesaccount ${email} hoort bij geen actief lid met recht op een account`);
            await this.accountService.verwijderGoogleAccount(gebruikersnaam);
         }
         catch (err)
         {
            this.logger.error(`Verwijderen weesaccount ${email} mislukt: ${err}`);
            await this.errorMailService.sendSyncError(`Google bulk sync: verwijderen weesaccount ${email} mislukt`, err);
         }
      }
   }

   /**
    * Verwijdert accounts met een extern ID (Helios database ID) waarvan het lid niet meer als
    * actief lid in Helios bestaat (verwijderd, of definitief uit de database gehaald), of waarvan
    * het lid een lidtype zonder recht op een account heeft (bv. cursist).
    *
    * Draait na de bulk sync, zodat het externe ID van alle accounts van actieve leden al klopt
    * (bv. als een GMAIL van een verwijderd lid opnieuw is uitgegeven aan een ander lid).
    *
    * Veiligheid: Workspace beheerders worden nooit verwijderd, en bij een lege ledenlijst of meer
    * dan MAX_WEES_ACCOUNTS te verwijderen accounts wordt niets verwijderd.
    */
   private async ruimVerwijderdeLedenOp(actief: LidRecord[]): Promise<void>
   {
      if (actief.length === 0)
      {
         this.logger.warn('Geen actieve leden uit Helios ontvangen, opruimen accounts van verwijderde leden overgeslagen');
         return;
      }

      // Een account hoort weg als het lid niet meer actief is, of als het lid wel actief is maar een
      // lidtype heeft zonder recht op een account (bv. cursist). Dat laatste kan syncLid niet zien
      // als het lid geen GMAIL heeft: het account is dan alleen via het extern ID aan het lid gekoppeld.
      const actiefPerId = new Map(actief.filter((l) => !l.VERWIJDERD).map((l) => [String(l.ID), l]));
      const accounts = await this.accountService.getAccountsMetExternId();
      const teVerwijderen = accounts.filter((a) =>
      {
         const lid = actiefPerId.get(externId(a)!);
         return !lid || !heeftGoogleLidtype(lid.LIDTYPE_ID);
      });

      this.logger.log(`Accounts van verwijderde leden of leden zonder recht: ${teVerwijderen.length} gevonden (${accounts.length} accounts met extern ID)`);
      if (teVerwijderen.length === 0) return;

      if (teVerwijderen.length > MAX_WEES_ACCOUNTS)
      {
         const melding = `${teVerwijderen.length} accounts van verwijderde leden of leden zonder recht gevonden, meer dan het maximum van ${MAX_WEES_ACCOUNTS}. ` +
            `Er is niets verwijderd. Controleer handmatig:\n` +
            teVerwijderen.map((a) => `${a.primaryEmail} (lid ID ${externId(a)})`).join('\n');
         this.logger.warn(melding);
         await this.errorMailService.sendSyncError('Google bulk sync: te veel accounts van verwijderde leden, niets verwijderd', melding);
         return;
      }

      for (const account of teVerwijderen)
      {
         const email = account.primaryEmail!;
         if (account.isAdmin || account.isDelegatedAdmin)
         {
            this.logger.warn(`Account ${email} (lid ID ${externId(account)}) is Workspace beheerder, niet verwijderd`);
            continue;
         }
         try
         {
            this.logger.log(`Account ${email} hoort bij lid ID ${externId(account)} dat niet actief is of geen recht heeft op een account`);
            await this.accountService.verwijderGoogleAccount(email.split('@')[0]);
         }
         catch (err)
         {
            this.logger.error(`Verwijderen account ${email} mislukt: ${err}`);
            await this.errorMailService.sendSyncError(`Google bulk sync: verwijderen account ${email} mislukt`, err);
         }
      }
   }

   /** Genormaliseerde Google gebruikersnaam van een lid, of null */
   private gebruikersnaam(lid: LidRecord | null): string | null
   {
      return lid?.GMAIL?.trim().toLowerCase() || null;
   }

   /**
    * Voert de sync uit voor één event. Fouten worden gelogd en per mail gemeld, maar niet
    * doorgegooid: een mislukte sync mag de verwerking van volgende events niet blokkeren.
    */
   private async verwerkEvent(type: HeliosMqttEvent['type'], lid: LidRecord, voor: LidRecord | null): Promise<void>
   {
      try
      {
         const meldingen = await this.syncLid(type, lid, voor);
         if (meldingen.length > 0) await this.errorMailService.sendSyncError('Google groepen of licentie niet bijgewerkt', meldingen.join('\n'));
      }
      catch (err)
      {
         this.logger.error(`Google sync mislukt voor ${lid.NAAM} (${lid.INLOGNAAM}): ${err}`);
         await this.errorMailService.sendSyncError(`Google sync mislukt voor ${lid.NAAM} (${lid.INLOGNAAM})`, err);
      }
   }

   // ---------------------------------------------------------------------------
   // Sync logic
   // ---------------------------------------------------------------------------

   /**
    * Brengt het Google account van één lid in de gewenste toestand:
    * aanmaken, bijwerken (incl. hernoemen en deblokkeren), of verwijderen.
    *
    * @param type  soort MQTT event (toevoegen / aanpassen / verwijderen)
    * @param lid   nieuwe toestand van het lid (bij verwijderen de laatst bekende toestand)
    * @param voor  oude toestand van het lid, null bij een nieuw lid
    * @returns     meldingen als alleen groepen van rollen of de licentie niet bijgewerkt konden worden, zie
    *              syncRolGroepen en syncLicentie
    */
   private async syncLid(type: HeliosMqttEvent['type'], lid: LidRecord, voor: LidRecord | null): Promise<string[]>
   {
      // Gebruikersnamen genormaliseerd, zodat hoofdletters / spaties geen valse wijziging opleveren
      const oudeNaam = this.gebruikersnaam(voor);
      const nieuweNaam = this.gebruikersnaam(lid);

      if (!nieuweNaam && !oudeNaam)
      {
         this.logger.verbose(`Lid ${lid.NAAM} (${lid.ID}) heeft geen Google account informatie, overslaan`);
         return [];
      }

      // Een lid heeft recht op een account als het niet verwijderd is, een gebruikersnaam heeft
      // en een lidtype dat een account krijgt
      const verwijderEvent = type === VERWIJDERD || type === ELIMINEER;
      const heeftRechtOpGoogleAccount = !verwijderEvent && !lid.VERWIJDERD && !!nieuweNaam && heeftGoogleLidtype(lid.LIDTYPE_ID);

      // Zoek het bestaande account. Bij een gewijzigde GMAIL staat het account nog onder de oude naam;
      // 'gebruikersnaam' is de naam waaronder het account nu in Google bekend is.
      let gebruikersnaam = nieuweNaam ?? oudeNaam!;
      let account = nieuweNaam ? await this.accountService.getGoogleAccount(nieuweNaam) : null;
      if (!account && oudeNaam && oudeNaam !== nieuweNaam)
      {
         account = await this.accountService.getGoogleAccount(oudeNaam);
         if (account) gebruikersnaam = oudeNaam;
      }

      // Geen recht (meer) op een account → verwijderen als het er is
      if (!heeftRechtOpGoogleAccount)

      {
         if (!account)
         {
            this.logger.debug(`Lid ${lid.NAAM} heeft geen recht op een Google account en heeft er geen, overslaan`);
            return [];
         }
         this.logger.log(`Lid ${lid.NAAM} (LIDTYPE_ID=${lid.LIDTYPE_ID}, VERWIJDERD=${lid.VERWIJDERD}) heeft geen recht meer op Google account`);
         await this.accountService.verwijderGoogleAccount(gebruikersnaam);
         return [];
      }

      // Wel recht → account aanmaken, of alleen de afwijkende velden bijwerken
      const gewenst = this.bouwGegevens(lid, nieuweNaam!);

      const nieuwAccount = !account;
      if (!account)
      {
         account = await this.accountService.maakGoogleAccount(gewenst);
      }
      else
      {
         const wijzigingen = this.bepaalWijzigingen(account, gewenst);
         if (Object.keys(wijzigingen).length === 0)
         {
            this.logger.verbose(`Geen wijzigingen voor Google account ${account.primaryEmail}`);
         }
         else
         {
            // het gewijzigde account teruggeven: bij een nieuw extern ID is de avatar marker weg
            account = await this.accountService.wijzigGoogleAccount(gebruikersnaam, wijzigingen);
         }
      }

      // Na een eventuele hernoeming staat het account onder de nieuwe naam.
      // Bij een nieuw account hoeven de huidige groepen niet opgevraagd te worden.
      const huidigeGroepen = nieuwAccount ? [] : await this.accountService.getGroepen(nieuweNaam!);
      await this.syncLidtypeGroep(nieuweNaam!, lid, huidigeGroepen);
      const meldingen = await this.syncRolGroepen(nieuweNaam!, lid, huidigeGroepen);
      await this.syncFoto(nieuweNaam!, account, lid);
      const licentieFout = await this.syncLicentie(nieuweNaam!, account, lid, nieuwAccount);
      return licentieFout ? [...meldingen, licentieFout] : meldingen;
   }

   /**
    * Geeft het account een Workspace licentie, of trekt die in, volgens GOOGLE_LICENTIE van het lid.
    *
    * Er verandert niets als GOOGLE_LICENTIE_SKU leeg is, als Helios het veld niet meestuurt (oude versie: dan zou ieder
    * lid zijn licentie verliezen) en bij een Workspace beheerder wordt een licentie nooit ingetrokken.
    *
    * Zonder licentie kan het lid nog gewoon inloggen. Een fout laat de sync van het account daarom niet mislukken; de
    * melding gaat terug naar de aanroeper, die er één mail van maakt (en niet één per lid bij een ontbrekende scope).
    */
   private async syncLicentie(gebruikersnaam: string, account: GoogleAccount, lid: LidRecord, nieuwAccount: boolean): Promise<string | undefined>
   {
      if (!this.accountService.beheertLicenties() || typeof lid.GOOGLE_LICENTIE !== 'boolean') return undefined;

      try
      {
         let heeft = await this.accountService.heeftLicentie(gebruikersnaam);

         // Google kent een nieuw account de licentie automatisch toe, maar pas even na het aanmaken. Moet het lid geen
         // licentie hebben, dan daarop wachten. Komt hij later nog, dan trekt de nachtelijke bulk sync hem in.
         for (let poging = 1; nieuwAccount && !lid.GOOGLE_LICENTIE && !heeft && poging <= LICENTIE_POGINGEN; poging++)
         {
            await new Promise((resolve) => setTimeout(resolve, this.licentieWachttijd));
            heeft = await this.accountService.heeftLicentie(gebruikersnaam);
         }

         if (lid.GOOGLE_LICENTIE && !heeft)
         {
            await this.accountService.geefLicentie(gebruikersnaam);
         }
         else if (!lid.GOOGLE_LICENTIE && heeft)
         {
            if (account.isAdmin || account.isDelegatedAdmin)
            {
               this.logger.warn(`Account van ${lid.NAAM} is Workspace beheerder, licentie niet ingetrokken`);
               return undefined;
            }
            await this.accountService.trekLicentieIn(gebruikersnaam);
         }
         return undefined;
      }
      catch (err)
      {
         const melding = `Licentie van ${lid.NAAM} (${lid.ID}) niet bijgewerkt: ${err}`;
         this.logger.error(melding);
         return melding;
      }
   }

   /**
    * Zet de profielfoto van het account gelijk aan de avatar in Helios (AVATAR).
    *
    * Welke avatar er op Google staat, houden we bij in een externalId (avatarMarker): AVATAR bevat een
    * tijdstempel in de bestandsnaam, dus een nieuwe foto geeft een nieuwe url. Alleen bij een andere url
    * wordt de foto opnieuw geüpload.
    *  - avatar in Helios, andere (of geen) marker → foto uploaden, marker bijwerken
    *  - geen avatar (of PRIVACY: dan geeft Helios geen AVATAR), wel een marker → foto verwijderen
    *  - geen avatar en geen marker → niets doen, een foto die het lid zelf in Google gezet heeft blijft staan
    *
    * Een mislukte foto mag de sync van het account niet laten falen: alleen een waarschuwing, de marker
    * blijft ongewijzigd, zodat de volgende sync het opnieuw probeert.
    */
   private async syncFoto(gebruikersnaam: string, account: GoogleAccount, lid: LidRecord): Promise<void>
   {
      const gewenst = lid.AVATAR?.trim() || undefined;
      const huidig = avatarMarker(account);
      if (gewenst === huidig) return;

      try
      {
         if (gewenst)
         {
            const foto = await downloadAvatar(gewenst);
            await this.accountService.zetFoto(gebruikersnaam, foto.data, foto.mimeType);
         }
         else
         {
            await this.accountService.verwijderFoto(gebruikersnaam);
         }
         await this.accountService.zetAvatarMarker(gebruikersnaam, account, gewenst);
      }
      catch (err)
      {
         this.logger.warn(`Profielfoto van ${lid.NAAM} (${lid.ID}) niet bijgewerkt: ${err}`);
      }
   }

   /**
    * Koppelt het account aan groepen: toevoegen aan de gewenste groepen, en verwijderen uit de beheerde groepen die niet
    * gewenst zijn. Andere groepen blijven ongemoeid.
    *
    * @param gewenst  adressen van de groepen waar het account in hoort
    * @param beheerd  adressen van de groepen waar het account uit verwijderd mag worden
    * @param huidig   adressen van de groepen waar het account nu in zit
    */
   private async koppelGroepen(gebruikersnaam: string, gewenst: string[], beheerd: string[], huidig: string[]): Promise<void>
   {
      // Eerst toevoegen, daarna verwijderen, zodat het account nooit (tijdelijk) in geen enkele groep zit
      for (const groep of gewenst.filter((g) => !huidig.includes(g)))
      {
         await this.accountService.voegToeAanGroep(gebruikersnaam, groep);
      }

      for (const groep of huidig.filter((g) => beheerd.includes(g) && !gewenst.includes(g)))
      {
         await this.accountService.verwijderUitGroep(gebruikersnaam, groep);
      }
   }

   /** Zorgt dat het account in de groep van het lidtype zit (leden / donateurs), of in geen van beide */
   private async syncLidtypeGroep(gebruikersnaam: string, lid: LidRecord, huidig: string[]): Promise<void>
   {
      const groep = GOOGLE_LIDTYPE_GROEP[lid.LIDTYPE_ID as HeliosLidTypes];
      const beheerd = GOOGLE_BEHEERDE_GROEPEN.map((g) => this.accountService.groepAdres(g));
      await this.koppelGroepen(gebruikersnaam, groep ? [this.accountService.groepAdres(groep)] : [], beheerd, huidig);
   }

   /**
    * Zorgt dat het account in de groepen van zijn rollen zit (GOOGLE_ROL_GROEPEN), en niet in die van andere rollen.
    *
    * Er verandert niets als Helios ROLLEN_ID niet meestuurt (oude versie: dan zou ieder lid uit de groepen gaan).
    * Een fout, zoals een groep die niet bestaat, houdt de andere groepen en de rest van de sync niet tegen.
    *
    * @returns  meldingen van groepen die niet bijgewerkt konden worden
    */
   private async syncRolGroepen(gebruikersnaam: string, lid: LidRecord, huidig: string[]): Promise<string[]>
   {
      if (lid.ROLLEN_ID === undefined) return [];

      const rollen = (lid.ROLLEN_ID ?? '').split(',').filter(Boolean).map(Number);
      const meldingen: string[] = [];

      for (const { rol, groep } of GOOGLE_ROL_GROEPEN)
      {
         const heeftRol = rollen.includes(rol);
         try
         {
            const adres = await this.accountService.zoekGroepAdres(groep);
            if (adres)
            {
               await this.koppelGroepen(gebruikersnaam, heeftRol ? [adres] : [], [adres], huidig);
            }
            else if (heeftRol)
            {
               // zonder naam van het lid, zodat de bulk sync dit maar één keer meldt
               meldingen.push(`Google groep "${groep}" bestaat niet, leden met de rol ${Rol[rol]} zijn niet toegevoegd`);
            }
         }
         catch (err)
         {
            meldingen.push(`Groep "${groep}" van ${lid.NAAM} (${lid.ID}) niet bijgewerkt: ${err}`);
         }
      }

      for (const melding of meldingen) this.logger.error(melding);
      return meldingen;
   }

   /** Vertaalt een Helios lid naar de gewenste gegevens van het Google account */
   private bouwGegevens(lid: LidRecord, gebruikersnaam: string): GoogleAccountGegevens
   {
      const achternaam = [lid.TUSSENVOEGSEL, lid.ACHTERNAAM].filter((s) => s?.trim()).join(' ').trim();

      return {
         gebruikersnaam,
         voornaam: lid.VOORNAAM?.trim() || lid.NAAM,
         achternaam: achternaam || lid.NAAM,     // Google vereist een niet-lege achternaam
         herstelEmail: lid.EMAIL?.trim() || undefined,
         herstelTelefoon: this.telefoonNaarE164(lid),
         orgUnit: GOOGLE_LIDTYPE_ORG_UNIT[lid.LIDTYPE_ID as HeliosLidTypes],
         externId: String(lid.ID),
      };
   }

   /**
    * Zet het mobiele nummer van een lid om naar E.164 notatie (+31612345678), zoals Google dat
    * eist voor recoveryPhone. Nederlandse nummers zonder landcode krijgen +31.
    * Geeft undefined als er geen nummer is of het niet om te zetten is.
    */
   private telefoonNaarE164(lid: LidRecord): string | undefined
   {
      const invoer = lid.MOBIEL?.trim();
      if (!invoer) return undefined;

      // Alleen cijfers en een eventuele + aan het begin overhouden
      let nummer = invoer.replace(/(?!^\+)[^\d]/g, '');

      if (nummer.startsWith('00'))
      {
         nummer = '+' + nummer.slice(2);          // 0031612345678 → +31612345678
      }
      else if (/^0\d{9}$/.test(nummer))
      {
         nummer = '+31' + nummer.slice(1);        // 0612345678 → +31612345678
      }

      nummer = nummer.replace(/^\+310/, '+31');    // +31 (0)6 12345678 → +31612345678

      if (!/^\+[1-9]\d{7,14}$/.test(nummer))
      {
         this.logger.warn(`Mobiel nummer '${invoer}' van ${lid.NAAM} (${lid.ID}) is niet om te zetten naar internationale notatie, niet naar Google gestuurd`);
         return undefined;
      }
      return nummer;
   }

   /**
    * Vergelijkt het bestaande Google account met de gewenste gegevens en geeft alleen de
    * velden terug die afwijken. Een leeg object betekent: niets te doen.
    */
   private bepaalWijzigingen(
      account: GoogleAccount,
      gewenst: GoogleAccountGegevens,
   ): Partial<GoogleAccountGegevens> & { geblokkeerd?: boolean }
   {
      const wijzigingen: Partial<GoogleAccountGegevens> & { geblokkeerd?: boolean } = {};

      if (account.primaryEmail?.toLowerCase() !== this.accountService.emailAdres(gewenst.gebruikersnaam))
      {
         wijzigingen.gebruikersnaam = gewenst.gebruikersnaam;
      }
      if (account.name?.givenName !== gewenst.voornaam || account.name?.familyName !== gewenst.achternaam)
      {
         wijzigingen.voornaam = gewenst.voornaam;
         wijzigingen.achternaam = gewenst.achternaam;
      }
      if ((account.recoveryEmail ?? '').toLowerCase() !== (gewenst.herstelEmail ?? '').toLowerCase())
      {
         wijzigingen.herstelEmail = gewenst.herstelEmail ?? '';
      }
      if ((account.recoveryPhone ?? '') !== (gewenst.herstelTelefoon ?? ''))
      {
         wijzigingen.herstelTelefoon = gewenst.herstelTelefoon ?? '';
      }
      if (externId(account) !== gewenst.externId)
      {
         wijzigingen.externId = gewenst.externId;
      }
      const orgUnit = this.nieuweOrgUnit(account, gewenst.orgUnit);
      if (orgUnit)
      {
         wijzigingen.orgUnit = orgUnit;
      }
      // Een lid met recht op een account hoort niet geblokkeerd te zijn
      if (account.suspended)
      {
         wijzigingen.geblokkeerd = false;
      }
      return wijzigingen;
   }

   /**
    * De OU waar het account naartoe moet, of undefined als het goed staat. Een OU onder de gewenste OU, bv.
    * /Leden/Bestuur, is ook goed. Zonder eigen OU voor het lidtype (starttoren) gaat een account alleen uit de OU van
    * een ander lidtype; een OU die een beheerder zelf gekozen heeft blijft dan staan.
    */
   private nieuweOrgUnit(account: GoogleAccount, gewenst: string | undefined): string | undefined
   {
      const huidig = (account.orgUnitPath || '/').toLowerCase();
      const staatIn = (ou: string) => huidig === ou.toLowerCase() || huidig.startsWith(`${ou.toLowerCase()}/`);

      if (gewenst) return staatIn(gewenst) ? undefined : gewenst;

      const inAndereOrgUnit = Object.values(GOOGLE_LIDTYPE_ORG_UNIT).some(staatIn);
      const standaard = this.accountService.standaardOrgUnit();
      return inAndereOrgUnit && !staatIn(standaard) ? standaard : undefined;
   }
}




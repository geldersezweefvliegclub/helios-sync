export const TOEVOEGEN = 'toevoegen';
export const AANPASSEN = 'aanpassen';
export const VERWIJDERD = 'verwijderd';   // soft delete: record krijgt VERWIJDERD = true
export const HERSTEL = 'herstel';         // soft delete ongedaan gemaakt
export const ELIMINEER = 'elimineer';     // record definitief verwijderd

export type HeliosMqttType =
   | typeof TOEVOEGEN
   | typeof AANPASSEN
   | typeof VERWIJDERD
   | typeof HERSTEL
   | typeof ELIMINEER;

export interface RawMqttMessage<T = RawHeliosMqttData> {
   type: string;        // HeliosMqttType op gezc/helios, FACTUUR_CONTRIBUTIE of FACTUUR_DDWV op gezc/helios/factuur
   table: string;
   data: T;
   timestamp: string;
}

// types van de factuurberichten die FacturenService in Helios.js op <MQTT_TOPIC>/factuur (gezc/helios/factuur)
// publiceert. Ieder type heeft zijn eigen bericht en wordt door een eigen functie verwerkt
export const FACTUUR_CONTRIBUTIE = 'factuur_contributie';    // ContributieFactuurBericht, uit oper_facturen
export const FACTUUR_DDWV = 'factuur_ddwv';                  // DdwvFactuurBericht, uit oper_transacties

// gelijk aan ContributieFactuurBericht in Helios.js (src/modules/facturen/FactuurBericht.ts)
export interface ContributieFactuurBericht {
   FACTUUR_ID: number;
   FACTUUR_GUID: string;         // oper_facturen record, voor het opslaan van FACTUUR_NUMMER
   LID_ID: number;
   LIDNR: string | null;
   NAAM: string | null;
   JAAR: number;
   DATUM: string;                // YYYY-MM-DD, de dag van uploaden
   OMSCHRIJVING: string | null;
   REGELS: ContributieFactuurRegel[];
}

export interface ContributieFactuurRegel {
   CODE: string | null;          // de lidmaatschapscode
   OMSCHRIJVING: string | null;
   AANTAL: number;
   BEDRAG_PER_EENHEID: number;
}

// gelijk aan DdwvFactuurBericht in Helios.js (src/modules/facturen/FactuurBericht.ts)
export interface DdwvFactuurBericht {
   LID_ID: number;
   LIDNR: string | null;
   NAAM: string | null;
   DATUM: string;                // YYYY-MM-DD, de vliegdag
   OMSCHRIJVING: string | null;
   REGELS: DdwvFactuurRegel[];
}

export interface DdwvFactuurRegel {
   TRANSACTIE_ID: number;        // oper_transacties record
   TRANSACTIE_GUID: string;      // oper_transacties record, voor het opslaan van EXT_REF
   CODE: string | null;          // EXT_REF van het transactietype: de grootboekrekening
   OMSCHRIJVING: string | null;
   AANTAL: number;
   BEDRAG_PER_EENHEID: number;
}

export interface RawHeliosMqttData {
   voor?: Record<string, unknown>[];
   data?: Record<string, unknown>;
   resultaat?: Record<string, unknown>[];
   record_id?: number;
   record_guid?: string | null;   // de GUID van het record, om het op te vragen bij Helios.js (GetObject?GUID=)
}

// topic waaronder iedere applicatie zijn heartbeat verstuurt: gezc/heartbeat/<applicatie>/<INSTANCE> (zie
// heartbeat.bericht.ts), retained. Helios.js luistert op gezc/heartbeat/#
export const HEARTBEAT_TOPIC = 'gezc/heartbeat';

export interface HeartbeatBericht {
  NAAM: string;                       // <applicatie>/<INSTANCE>
  STATUS_GOED: boolean;               // onwaar als er sinds de vorige heartbeat een fout gelogd is
  TIJD?: string;                      // ISO tijd van versturen; ontbreekt in de Last Will
  DETAILS: {
    UPTIME: number | null;            // uren, 1 decimaal; null in de Last Will
    VERSIE: string;                   // versie uit package.json
    LAATSTE_FOUT_TIJD: string | null; // ISO tijd van de laatste fout
    LAATSTE_FOUT: string | null;      // de laatste fout uit de log, "Heel veel fouten" of de reden van stoppen
  };
}

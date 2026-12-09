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
   type: string;        // HeliosMqttType op gezc/helios, FACTUUR_UPLOAD op gezc/helios/factuur
   table: string;
   data: T;
   timestamp: string;
}

// type van het bericht dat FacturenService in Helios.js op <MQTT_TOPIC>/factuur (gezc/helios/factuur) publiceert
export const FACTUUR_UPLOAD = 'factuur_upload';

// data van factuur_upload, gelijk aan FactuurBericht in Helios.js (src/modules/facturen/FactuurBericht.ts)
export interface FactuurBericht {
   FACTUUR_ID: number | null;    // null bij een DDWV factuur uit transacties
   FACTUUR_GUID: string | null;  // oper_facturen record, voor het opslaan van FACTUUR_NUMMER; null bij DDWV
   LID_ID: number;
   LIDNR: string | null;
   NAAM: string | null;
   JAAR: number | null;          // null bij een DDWV factuur
   DATUM: string;                // YYYY-MM-DD
   OMSCHRIJVING: string | null;
   REGELS: FactuurRegel[];
}

export interface FactuurRegel {
   TRANSACTIE_ID: number | null; // oper_transacties record, null bij een contributiefactuur
   TRANSACTIE_GUID: string | null; // oper_transacties record, voor het opslaan van EXT_REF; null bij contributie
   CODE: string | null;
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

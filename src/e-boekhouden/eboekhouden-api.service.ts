import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface EbMemberSummary {
  id: number;
  memberNumber: string;
  name: string;
}

export interface EbMember {
  id: number;
  memberNumber: string;
  name: string;
  salutation?: string;
  address?: string;
  postalCode?: string;
  city?: string;
  phoneNumber?: string;
  mobilePhoneNumber?: string;
  emailAddress?: string;
  freeText1?: string;  // stores Helios ID
}

export interface EbMemberBody {
  memberNumber?: string;
  name: string;
  salutation?: string;
  address?: string;
  postalCode?: string;
  city?: string;
  phoneNumber?: string;
  mobilePhoneNumber?: string;
  emailAddress?: string;
  freeText1?: string;  // Helios ID
}

export type EbVatCode = 'HOOG_VERK_21' | 'LAAG_VERK_9' | 'VERL_VERK' | 'GEEN' | string;

export interface EbInvoiceItem {
  quantity: number;
  code?: string;
  description: string;
  pricePerUnit: number;
  vatCode: EbVatCode;
  ledgerId: number;
  costCenterId?: number | null;
}

export interface EbInvoiceBody {
  invoiceNumber?: string;       // leeg = e-Boekhouden kiest het volgende nummer
  relationId: number;
  date: string;                 // YYYY-MM-DD
  termOfPayment: number;        // dagen
  inExVat?: 'IN' | 'EX';
  templateId: number;
  reference?: string;
  text?: string;
  email?: EbInvoiceEmail;       // aanwezig = e-Boekhouden mailt de factuur direct naar de relatie
  mutation?: EbInvoiceMutation; // aanwezig = de factuur wordt ook in de boekhouding verwerkt
  items: EbInvoiceItem[];
}

export interface EbInvoiceEmail {
  fromEmail: string;
  fromName: string;
  subject: string;
  body: string;                 // HTML
}

export interface EbInvoiceMutation {
  description?: string;
}

export interface EbCreatedInvoice {
  id: number;
  invoiceNumber: string;
  inExVat: 'IN' | 'EX';
}

export interface EbInvoice {
  id: number;
  invoiceNumber: string;
  relationId: number;
  date: string;
  reference?: string;
  text?: string;
  termOfPayment: number;
  inExVat: 'IN' | 'EX';
  templateId: number;
  emailTemplateId?: number;
  totalExcl: number;
  totalAmount: number;
  vatAmount: number;
  urlPdfFile?: string;
  items: EbInvoiceItem[];
}

interface EbList<T> { items: T[]; count: number }

// wachttijden (ms) voor het opnieuw proberen van een GET als de verbinding wegvalt
const RETRY_WACHTTIJDEN = [250, 1000];

@Injectable()
export class EboekhoudenApiService {
  private readonly logger = new Logger(EboekhoudenApiService.name);
  private sessionToken: string | null = null;
  private sessionExpiry: number = 0;

  constructor(private readonly config: ConfigService) {}

  private get baseUrl(): string {
    const url = this.config.getOrThrow<string>('EB_BASE_URL');
    return url.endsWith('/') ? url.slice(0, -1) : url;
  }

  private async getSessionToken(): Promise<string> {
    if (this.sessionToken && Date.now() < this.sessionExpiry) {
      return this.sessionToken;
    }

    const accessToken = this.config.getOrThrow<string>('EB_ACCESS_TOKEN');
    const source = this.config.get<string>('EB_SOURCE', 'helios');

    this.logger.debug('Opening new eBoekhouden session');
    const response = await fetch(`${this.baseUrl}/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken, source }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`eBoekhouden session failed ${response.status}: ${body}`);
    }

    const data = await response.json() as { token: string; expiresIn: number };
    this.sessionToken = data.token;
    // Refresh 60s before expiry
    this.sessionExpiry = Date.now() + (data.expiresIn - 60) * 1000;
    return this.sessionToken;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.getSessionToken();
    const url = `${this.baseUrl}${path}`;

    this.logger.debug(`${method} ${url}`);
    const response = await this.fetchMetRetry(url, {
      method,
      headers: {
        'Authorization': token,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`eBoekhouden ${method} ${path} failed ${response.status}: ${text}`);
    }

    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  // e-Boekhouden kan een (keep-alive) verbinding sluiten die fetch net wil hergebruiken: 'other side closed'.
  // Alleen een GET wordt dan opnieuw geprobeerd; bij een POST of PATCH is niet bekend of die al verwerkt is, en
  // opnieuw versturen kan een dubbele factuur geven
  private async fetchMetRetry(url: string, init: RequestInit): Promise<Response> {
    for (let poging = 0; ; poging++) {
      try {
        return await fetch(url, init);
      } catch (err) {
        if (init.method !== 'GET' || poging >= RETRY_WACHTTIJDEN.length) throw err;
        const oorzaak = (err as { cause?: unknown }).cause ?? err;
        this.logger.warn(`GET ${url} verbinding mislukt (${oorzaak}), opnieuw proberen`);
        await new Promise((resolve) => setTimeout(resolve, RETRY_WACHTTIJDEN[poging]));
      }
    }
  }

  async findMemberByNumber(memberNumber: string): Promise<EbMemberSummary | null> {
    const result = await this.request<{ items: EbMemberSummary[]; count: number }>(
      'GET',
      `/v1/member?memberNumber=${encodeURIComponent(memberNumber)}&limit=1`,
    );
    return result.items[0] ?? null;
  }

  async getMember(id: number): Promise<EbMember> {
    return this.request<EbMember>('GET', `/v1/member/${id}`);
  }

  async createMember(body: EbMemberBody): Promise<EbMember> {
    return this.request<EbMember>('POST', '/v1/member', body);
  }

  async updateMember(id: number, body: EbMemberBody): Promise<void> {
    await this.request<void>('PATCH', `/v1/member/${id}`, body);
  }

  // ---------------------------------------------------------------------------
  // Facturen
  // ---------------------------------------------------------------------------

  async findRelationByCode(code: string): Promise<{ id: number; type: string; code: string } | null> {
    const result = await this.request<EbList<{ id: number; type: string; code: string }>>(
      'GET', `/v1/relation?id=${encodeURIComponent(code)}&limit=1`);
    return result.items[0] ?? null;
  }

  async findLedgerByCode(code: string): Promise<{ id: number; code: string; description: string } | null> {
    const result = await this.request<EbList<{ id: number; code: string; description: string }>>(
      'GET', `/v1/ledger?code=${encodeURIComponent(code)}&limit=1`);
    return result.items[0] ?? null;
  }

  async findInvoiceTemplateByName(name: string): Promise<{ id: number; name: string; active: boolean } | null> {
    const result = await this.request<EbList<{ id: number; name: string; active: boolean }>>(
      'GET', `/v1/invoicetemplate?name=${encodeURIComponent(name)}&limit=1`);
    return result.items[0] ?? null;
  }

  /** Alle facturen van een relatie (lijst zonder regels), paged. */
  async getInvoicesOfRelation(relationId: number): Promise<{ id: number; invoiceNumber: string; reference?: string }[]> {
    const PAGE = 2000;
    const all: { id: number; invoiceNumber: string; reference?: string }[] = [];
    let offset = 0;

    while (true) {
      const result = await this.request<EbList<{ id: number; invoiceNumber: string; reference?: string }>>(
        'GET', `/v1/invoice?relationId=${relationId}&limit=${PAGE}&offset=${offset}`);
      all.push(...result.items);
      if (result.items.length < PAGE) break;
      offset += PAGE;
    }

    return all;
  }

  async createInvoice(body: EbInvoiceBody): Promise<EbCreatedInvoice> {
    return this.request<EbCreatedInvoice>('POST', '/v1/invoice', body);
  }

  async getInvoice(id: number): Promise<EbInvoice> {
    return this.request<EbInvoice>('GET', `/v1/invoice/${id}`);
  }

  /** Fetch all members, paged. Returns the full list. */
  async getAllMembers(): Promise<EbMemberSummary[]> {
    const PAGE = 2000;
    const all: EbMemberSummary[] = [];
    let offset = 0;

    while (true) {
      const result = await this.request<{ items: EbMemberSummary[]; count: number }>(
        'GET',
        `/v1/member?limit=${PAGE}&offset=${offset}`,
      );
      all.push(...result.items);
      if (all.length >= result.count || result.items.length === 0) break;
      offset += PAGE;
    }

    return all;
  }
}

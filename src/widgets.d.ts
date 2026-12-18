export interface SlideshowOptions {
  /** Milliseconds between slides. Default `data-interval` or 6000. */
  readonly interval?: number;
  /** Default true unless `data-autoplay="false"`; always off with `prefers-reduced-motion`. */
  readonly autoplay?: boolean;
}

export interface SlideshowHandle {
  destroy(): void;
  goTo(index: number): void;
  next(): void;
  prev(): void;
  readonly index: number;
}

export interface LightboxEntry {
  readonly src: string;
  readonly caption?: string;
  readonly alt?: string;
  /** Shown before the counter, such as a letter or item number. From `data-serial`. */
  readonly serial?: string | null;
  readonly el?: Element;
}

export interface LightboxOptions {
  readonly document?: Document;
  /** Return true to leave a click alone. Default: ignore clicks while the CMS editor is in page edit mode. */
  readonly ignore?: (item: Element) => boolean;
  readonly t?: (key: string, vars?: Readonly<Record<string, string | number>>) => string;
}

export interface LightboxHandle {
  open(items: ReadonlyArray<Element | LightboxEntry>, start?: number): void;
  close(): void;
  next(): void;
  prev(): void;
  zoom(on?: boolean): void;
  readonly isOpen: boolean;
  readonly index: number;
  destroy(): void;
}

export interface YouTubeFacadesHandle {
  /** Enhances facades added since the last scan (clicks work without it). */
  refresh(): void;
  destroy(): void;
}

export declare function icon(doc: Document, name: string, size?: number): SVGSVGElement;
export declare function directionOf(el: Element | null | undefined): "ltr" | "rtl";
export declare function initSlideshow(root: Element | null | undefined, options?: SlideshowOptions): SlideshowHandle;
export declare function lightboxEntry(el: Element): Required<Omit<LightboxEntry, "serial">> & { serial: string | null };
export declare function lightboxGroupOf(item: Element, doc?: Document): Element[];
export declare function initLightbox(options?: LightboxOptions): LightboxHandle;
export declare function parseYouTubeId(input: string | null | undefined): string | null;
export declare function youTubeEmbedUrl(id: string): string;
export declare function youTubeThumbnailUrl(id: string): string;
export declare function initYouTubeFacades(root?: Document | Element): YouTubeFacadesHandle;

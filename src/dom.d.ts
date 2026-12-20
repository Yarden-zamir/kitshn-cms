type Child = Node | string | number | null | undefined | false | ReadonlyArray<Child>;

export interface ElementProps {
  readonly class?: string | ReadonlyArray<string | false | null | undefined>;
  readonly text?: string | number;
  readonly dataset?: Readonly<Record<string, string>>;
  readonly style?: Partial<CSSStyleDeclaration>;
  readonly attrs?: Readonly<Record<string, string | number | boolean | null | undefined>>;
  readonly [prop: string]: unknown;
}

export interface ButtonOptions {
  readonly variant?: "primary" | "ghost" | "danger" | "quiet" | (string & {});
  readonly icon?: string | Element;
  readonly iconOnly?: boolean;
  readonly title?: string;
  readonly class?: string;
  readonly disabled?: boolean;
  readonly attrs?: Readonly<Record<string, string | number | boolean | null | undefined>>;
}

export interface DialogChoice<T> {
  readonly label: string;
  readonly value: T;
  readonly variant?: ButtonOptions["variant"];
}

export declare function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: ElementProps | null, ...children: Child[]): HTMLElementTagNameMap[K];
export declare function btn(label: string, onClick: ((event: MouseEvent) => void) | null, opts?: ButtonOptions): HTMLButtonElement;
export declare function uiIcon(name: string, size?: number): SVGSVGElement;
export declare function trapTab(container: Element | null | undefined, event: KeyboardEvent): void;
export declare function confirmDialog<T = boolean>(
  host: Element,
  opts: { title?: string; message: string; choices?: ReadonlyArray<DialogChoice<T>>; cancelLabel?: string },
): Promise<T | null>;
export declare function modalDialog(
  host: Element,
  opts: {
    title?: string;
    body?: Child;
    actions?: Child;
    onClose?: () => void;
    className?: string;
  },
): { dialog: HTMLDivElement; overlay: HTMLDivElement; close: () => void };
export declare function toast(
  host: Element,
  message: string,
  kind?: "info" | "success" | "error",
  ms?: number,
  action?: { readonly label: string; readonly onClick: () => void } | null,
): HTMLElement;
export declare function downloadJson(filename: string, data: unknown): void;
export declare function pickFiles(opts?: { accept?: string; multiple?: boolean }): Promise<File[]>;
export declare function autosize(textarea: HTMLTextAreaElement): HTMLTextAreaElement;

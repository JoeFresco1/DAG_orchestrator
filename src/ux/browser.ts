/** Real-browser primitives for UX journey replay — specs/019-ux-journey-graph
 * UXG-04 (Increment 2). Chromium sessions are disposable per actor/profile,
 * targets are semantic `[data-ux]` bindings, every wait is condition-based,
 * and Playwright errors are classified so infrastructure trouble stays
 * distinguishable from product failures. The engine is opt-in: nothing in the
 * ordinary DAG path imports this module, and end users install it explicitly
 * with `pnpm ux:browser:install`. */
import { chromium, errors as playwrightErrors, type Browser, type BrowserContext, type Page } from 'playwright';
import { UxAdapterError, type UxSession } from './replay.js';

export interface UxBrowserProfile {
  viewport: { width: number; height: number };
  userAgent?: string;
}

export interface UxBrowserOptions {
  executablePath?: string;
  headless?: boolean;
  /** Condition wait budget for target visibility (default 5s). */
  visibleTimeoutMs?: number;
  /** Condition wait budget for navigation (default 10s). */
  navigationTimeoutMs?: number;
}

/** Map a Playwright failure to its UX failure class; never let it look like a product failure. */
function classify(error: unknown): UxAdapterError {
  if (error instanceof UxAdapterError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof playwrightErrors.TimeoutError) return new UxAdapterError(message, 'timeout');
  return new UxAdapterError(message, 'browser');
}

const targetSelector = (target: string): string => `[data-ux="${target}"]`;

export class UxBrowserSession implements UxSession {
  readonly actor: string;
  readonly profile: string;
  readonly context: BrowserContext;
  readonly page: Page;
  private readonly baseUrl: string;
  private readonly timeouts: { visible: number; navigation: number };

  constructor(actor: string, profile: string, context: BrowserContext, page: Page, baseUrl: string, timeouts: { visible: number; navigation: number }) {
    this.actor = actor;
    this.profile = profile;
    this.context = context;
    this.page = page;
    this.baseUrl = baseUrl;
    this.timeouts = timeouts;
  }

  async goto(path: string): Promise<void> {
    try {
      await this.page.goto(new URL(path, this.baseUrl).toString(), { waitUntil: 'domcontentloaded', timeout: this.timeouts.navigation });
    } catch (error) {
      throw classify(error);
    }
  }

  async reload(): Promise<void> {
    try {
      await this.page.reload({ waitUntil: 'domcontentloaded', timeout: this.timeouts.navigation });
    } catch (error) {
      throw classify(error);
    }
  }

  async click(target: string, options: { selector?: boolean } = {}): Promise<void> {
    try {
      await this.page.locator(options.selector ? target : targetSelector(target)).first().click({ timeout: this.timeouts.visible });
    } catch (error) {
      throw classify(error);
    }
  }

  async fill(target: string, value: string): Promise<void> {
    try {
      await this.page.locator(targetSelector(target)).first().fill(value, { timeout: this.timeouts.visible });
    } catch (error) {
      throw classify(error);
    }
  }

  /** Wait until the named target is visible; a timeout is an infrastructure condition, not a verdict. */
  async waitForVisible(target: string): Promise<void> {
    try {
      await this.page.locator(targetSelector(target)).first().waitFor({ state: 'visible', timeout: this.timeouts.visible });
    } catch (error) {
      throw classify(error);
    }
  }

  /** `visible` waits for its target (UXG-04); the answer is the assertion, not an exception. */
  async visible(target: string): Promise<boolean> {
    try {
      await this.page.locator(targetSelector(target)).first().waitFor({ state: 'visible', timeout: this.timeouts.visible });
      return true;
    } catch (error) {
      if (error instanceof playwrightErrors.TimeoutError) return false;
      throw classify(error);
    }
  }

  /** Observed value for `equals`: form controls report their value, everything else its rendered text. */
  async value(target: string): Promise<string> {
    try {
      const locator = this.page.locator(targetSelector(target)).first();
      const tag = await locator.evaluate((element) => element.tagName);
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return locator.inputValue({ timeout: this.timeouts.visible });
      return (await locator.innerText({ timeout: this.timeouts.visible })) ?? '';
    } catch (error) {
      throw classify(error);
    }
  }

  async attribute(selector: string, name: string): Promise<string> {
    try {
      return (await this.page.locator(selector).first().getAttribute(name, { timeout: this.timeouts.visible })) ?? '';
    } catch (error) {
      throw classify(error);
    }
  }

  async count(selector: string): Promise<number> {
    try {
      return await this.page.locator(selector).count();
    } catch (error) {
      throw classify(error);
    }
  }

  async screenshot(): Promise<Buffer> {
    try {
      return (await this.page.screenshot({ type: 'png', fullPage: false })) as Buffer;
    } catch (error) {
      throw classify(error);
    }
  }

  async cookies(): Promise<Array<{ name: string; value: string }>> {
    try {
      return (await this.context.cookies()).map(({ name, value }) => ({ name, value }));
    } catch (error) {
      throw classify(error);
    }
  }

  async close(): Promise<void> {
    try {
      await this.context.close();
    } catch {
      // Closing a disposed context is cleanup, not a finding.
    }
  }
}

/** One Chromium instance, many disposable actor sessions. */
export class UxBrowserPool {
  private browser?: Browser;
  private readonly options: Required<Pick<UxBrowserOptions, 'visibleTimeoutMs' | 'navigationTimeoutMs'>> & UxBrowserOptions;

  constructor(options: UxBrowserOptions = {}) {
    this.options = {
      visibleTimeoutMs: options.visibleTimeoutMs ?? 5_000,
      navigationTimeoutMs: options.navigationTimeoutMs ?? 10_000,
      ...options,
    };
  }

  async launch(): Promise<void> {
    try {
      this.browser = await chromium.launch({
        ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
        headless: this.options.headless ?? true,
      });
    } catch (error) {
      throw new UxAdapterError(error instanceof Error ? error.message : String(error), 'browser');
    }
  }

  async openSession(actor: string, profile: string, config: UxBrowserProfile, baseUrl: string): Promise<UxBrowserSession> {
    if (!this.browser) await this.launch();
    try {
      const context = await this.browser!.newContext({
        viewport: config.viewport,
        ...(config.userAgent ? { userAgent: config.userAgent } : {}),
      });
      const page = await context.newPage();
      return new UxBrowserSession(actor, profile, context, page, baseUrl, { visible: this.options.visibleTimeoutMs, navigation: this.options.navigationTimeoutMs });
    } catch (error) {
      throw classify(error);
    }
  }

  isConnected(): boolean {
    return this.browser?.isConnected() ?? false;
  }

  /** Close the engine but keep the stale handle, so later operations surface as
   * browser failures instead of silently launching a replacement. */
  async terminate(): Promise<void> {
    try {
      await this.browser?.close();
    } catch {
      // Already gone.
    }
  }

  async close(): Promise<void> {
    try {
      await this.browser?.close();
    } catch {
      // Disposal is best effort.
    } finally {
      this.browser = undefined;
    }
  }
}

/** True when the Chromium engine is installed and launchable (powers test skip logic). */
export async function chromiumAvailable(executablePath?: string): Promise<boolean> {
  try {
    const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

// Client for the store's admin API. Logs in by itself and renews the token when it expires.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_429_WAITS = 5;

export class StoreApi {
  #url; #email; #password; #access = null; #refresh = null;

  constructor({ url, email, password }) {
    const missing = Object.entries({ API_URL: url, ADMIN_EMAIL: email, ADMIN_PASSWORD: password }).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) throw new Error(`Set ${missing.join(', ')} in uploader/.env`);
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
      throw new Error('API_URL must start with https:// (your password would travel unprotected)');
    }
    this.#url = url.replace(/\/+$/, '');
    this.#email = email;
    this.#password = password;
  }

  async #send(method, path, makeBody, token) {
    for (let waits = 0; ; waits++) {
      const body = makeBody?.(); // rebuilt for every try
      const isForm = body instanceof FormData;
      let res;
      try {
        res = await fetch(`${this.#url}${path}`, {
          method,
          headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(body && !isForm && { 'Content-Type': 'application/json' }),
          },
          body: body && !isForm ? JSON.stringify(body) : body,
          redirect: 'error', // never carry the login to another address
          signal: AbortSignal.timeout(180000),
        });
      } catch (e) {
        const error = new Error(`Cannot reach the store API: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
        error.cutOff = ['EPIPE', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(e.cause?.code);
        throw error;
      }
      const json = await res.json().catch(() => null);
      if (res.status === 429 && waits < MAX_429_WAITS) {
        const seconds = Number(res.headers.get('retry-after') ?? res.headers.get('ratelimit-reset'));
        const ms = Math.min(Math.max(Number.isFinite(seconds) ? seconds : 60, 5), 1000) * 1000;
        console.log(`    store asked to slow down, waiting ${Math.round(ms / 1000)} sec`);
        await wait(ms);
        continue;
      }
      if (!res.ok || !json) {
        const details = (json?.errors ?? []).map((e) => `${e.field}: ${e.message}`);
        const error = new Error([`${res.status} ${json?.message ?? res.statusText}`, ...details].join('; '));
        error.status = res.status;
        throw error;
      }
      return json.data;
    }
  }

  #keep(data) {
    const tokens = data?.tokens ?? data;
    const { accessToken, refreshToken } = tokens ?? {};
    if (!accessToken) throw new Error('The store did not return an access token');
    this.#access = accessToken;
    this.#refresh = refreshToken ?? this.#refresh;
  }

  async login() {
    try {
      this.#keep(await this.#send('POST', '/admin/auth/login', () => ({ email: this.#email, password: this.#password })));
    } catch (e) {
      e.message = `Login failed: ${e.message}`;
      e.loginFailed = true;
      throw e;
    }
  }

  async #renew() {
    if (this.#refresh) {
      try {
        const refreshToken = this.#refresh;
        this.#keep(await this.#send('POST', '/admin/auth/refresh-token', () => ({ refreshToken })));
        return;
      } catch { /* fall back to a fresh login */ }
    }
    await this.login();
  }

  async request(method, path, makeBody) {
    if (!this.#access) await this.login();
    try {
      return await this.#send(method, path, makeBody, this.#access);
    } catch (e) {
      if (e.status !== 401) throw e;
      await this.#renew();
      return this.#send(method, path, makeBody, this.#access);
    }
  }

  async subcategory(id) {
    if (!/^[0-9a-f]{24}$/i.test(id ?? '')) throw new Error('--category-id must be the 24-character id from your store (see --store-categories)');
    const { category } = await this.request('GET', `/categories/${id}`);
    if (category.isRoot) throw new Error(`"${category.name}" is a root category, choose a subcategory`);
    return category;
  }

  async subcategories() {
    const out = [];
    for (let page = 1, pages = 1; page <= pages; page++) {
      const data = await this.request('GET', `/categories?limit=100&page=${page}`);
      pages = data.pagination.pages;
      out.push(...data.categories.filter((c) => !c.isRoot));
    }
    return out;
  }

  // Creates the product. If its slug is already there (an earlier run was cut off), returns that product instead.
  async createProduct(slug, makeForm) {
    try {
      return { ...(await this.request('POST', '/products', makeForm)), existed: false };
    } catch (e) {
      if (e.status !== 409) throw e;
      return { ...(await this.request('GET', `/products/slug/${slug}`)), existed: true };
    }
  }

  async getProduct(id) {
    return (await this.request('GET', `/products/${id}`)).product;
  }

  async setVariantImages(productId, variantId, makeForm) {
    return this.request('PATCH', `/products/${productId}/variants/${variantId}`, makeForm);
  }
}

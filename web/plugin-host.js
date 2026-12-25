import { $$, toast } from "./core.js";
export class PluginHost {
  constructor(ctx) {
    this.ctx = ctx;
    this.active = new Map();
    this.catalog = [];
    this._syncing = false;
    this._syncPromise = Promise.resolve();
  }
  applyCatalog(catalog) {
    this.catalog = catalog;
    this._syncing = true;
  }
  enabled(id) {
    const listed = this.catalog.some((p) => p.id === id && p.enabled);
    if (!listed) return false;
    return this._syncing ? true : this.active.has(id);
  }
  ready() {
    return this._syncPromise;
  }
  sync(catalog) {
    this.catalog = catalog;
    this._syncing = true;
    const run = this._syncPromise
      .catch(() => {})
      .then(() => this._syncImpl(catalog));
    this._syncPromise = run;
    return run;
  }
  async _syncImpl(catalog) {
    try {
      for (const [id, dispose] of this.active)
        if (!catalog.some((p) => p.id === id && (p.enabled || p.always_readable))) {
          dispose?.();
          this.active.delete(id);
        }
      const toLoad = catalog.filter(
        (p) => (p.enabled || p.always_readable) && !this.active.has(p.id),
      );
      if (toLoad.length) {
        const loaded = await Promise.all(
          toLoad.map(async (p) => {
            try {
              const module = await import(
                new URL(`./plugins/${p.id}.js`, import.meta.url).href
              );
              return { p, module, error: null };
            } catch (error) {
              return { p, module: null, error };
            }
          }),
        );
        for (const { p, module, error } of loaded) {
          if (this.active.has(p.id)) continue;
          if (error || !module) {
            console.error(`Plugin ${p.id}`, error);
            toast(`${p.name} 加载失败，其余功能仍可使用`, { error: true });
            continue;
          }
          try {
            this.active.set(p.id, await module.install(this.ctx));
          } catch (installErr) {
            console.error(`Plugin ${p.id}`, installErr);
            toast(`${p.name} 加载失败，其余功能仍可使用`, { error: true });
          }
        }
      }
      $$("[data-feature-nav]").forEach((el) => {
        const id = el.dataset.featureNav;
        const readable =
          catalog.some((p) => p.id === id && p.always_readable) &&
          this.active.has(id);
        el.hidden = !this.enabled(id) && !readable;
      });
      const count = document.getElementById("feature-count");
      if (count) count.textContent = String(catalog.length);
    } finally {
      this._syncing = false;
    }
  }
}

// Internal compiler hooks: only built-ins opt in to constant-option preparation.
export type Transform = (value: any, options?: Record<string, any>) => any;
export const preparations = new WeakMap<Transform, (options: Record<string, any>) => Transform>();

// Entry limits bound object overhead; these limits additionally bound retained
// string data. Strings use their worst-case UTF-16 storage size for weighting.
export const MAX_CACHEABLE_STRING_LENGTH = 4096;
export const MAX_RETAINED_CACHE_WEIGHT = 64 * 1024;

export function cacheValueWeight(value: any): number | undefined {
  switch (typeof value) {
    case 'string':
      return value.length <= MAX_CACHEABLE_STRING_LENGTH ? value.length * 2 : undefined;
    case 'bigint': {
      const text = String(value);
      return text.length <= MAX_CACHEABLE_STRING_LENGTH ? text.length * 2 : undefined;
    }
    case 'number':
      return 8;
    case 'boolean':
    case 'undefined':
      return 4;
    case 'object':
      return value === null ? 4 : undefined;
    default:
      return undefined;
  }
}

export function cacheKeyWeight(key: string): number | undefined {
  const weight = key.length * 2;
  return weight <= MAX_RETAINED_CACHE_WEIGHT ? weight : undefined;
}

export function createWeightedCache<Key, Value>(maxEntries: number) {
  const cache = new Map<Key, { value: Value; weight: number }>();
  let retainedWeight = 0;
  return {
    get(key: Key): Value | undefined {
      const entry = cache.get(key);
      if (!entry) {
        return undefined;
      }
      // Refresh insertion order so eviction follows least-recently-used access.
      cache.delete(key);
      cache.set(key, entry);
      return entry.value;
    },
    set(key: Key, value: Value, weight: number): boolean {
      if (weight < 0 || weight > MAX_RETAINED_CACHE_WEIGHT) {
        return false;
      }
      const existing = cache.get(key);
      if (existing) {
        retainedWeight -= existing.weight;
        cache.delete(key);
      }
      while (cache.size && (cache.size >= maxEntries
        || retainedWeight + weight > MAX_RETAINED_CACHE_WEIGHT)) {
        const oldestKey = cache.keys().next().value!;
        const oldest = cache.get(oldestKey)!;
        retainedWeight -= oldest.weight;
        cache.delete(oldestKey);
      }
      cache.set(key, { value, weight });
      retainedWeight += weight;
      return true;
    },
    clear() {
      cache.clear();
      retainedWeight = 0;
    },
  };
}

// Cache only immutable scalar inputs. Objects may have mutable coercion behavior,
// and undefined can mean the current time. Keep signed zero distinct by bypassing it.
export function memoizeFormat(format: Transform): Transform {
  const cache = createWeightedCache<any, any>(100);
  let misses = 0;
  return value => {
    if (misses >= 100) {
      return format(value);
    }
    const type = typeof value;
    if ((type !== 'string' && type !== 'number' && type !== 'bigint') || Object.is(value, -0)) {
      return format(value);
    }
    const valueWeight = cacheValueWeight(value);
    if (valueWeight === undefined) {
      return format(value);
    }
    const cached = cache.get(value);
    if (cached !== undefined) {
      misses = 0;
      return cached;
    }
    const output = format(value);
    if (++misses >= 100) {
      cache.clear();
      return output;
    }
    const outputWeight = cacheValueWeight(output);
    if (output === undefined || outputWeight === undefined) {
      return output;
    }
    cache.set(value, output, valueWeight + outputWeight);
    return output;
  };
}

// Dynamic arguments are evaluated by the generated function before this lookup.
// Only immutable option values can safely reuse a prepared closure.
export function prepareDynamic(prepare: (options: Record<string, any>) => Transform, keys: string[]) {
  const cache = createWeightedCache<string, Transform>(16);
  let previous: Record<string, any> | undefined;
  let previousRender: Transform | undefined;
  return (options: Record<string, any>): Transform | undefined => {
    let same = previous !== undefined;
    let key = '';
    let optionWeight = 0;
    let cacheable = true;
    for (const name of keys) {
      const value = options[name];
      const type = typeof value;
      if ((value !== null && type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'undefined')
        || (type === 'number' && !Number.isFinite(value))) {
        return undefined;
      }
      same = same && Object.is(value, previous![name]);
      const text = Object.is(value, -0) ? '-0' : String(value);
      const valueWeight = cacheValueWeight(value);
      if (valueWeight === undefined) {
        cacheable = false;
        same = false;
      } else if (cacheable) {
        optionWeight += valueWeight;
        key += type + ':' + text.length + ':' + text;
      }
    }
    if (!cacheable) {
      return prepare(options);
    }
    if (same) {
      return previousRender;
    }
    const keyWeight = cacheKeyWeight(key);
    if (keyWeight === undefined || keyWeight + optionWeight > MAX_RETAINED_CACHE_WEIGHT) {
      return prepare(options);
    }
    let render = cache.get(key);
    if (!render) {
      render = prepare(options);
      cache.set(key, render, keyWeight + optionWeight);
    }
    previous = options;
    previousRender = render;
    return render;
  };
}

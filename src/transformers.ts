import {
  preparations,
  memoizeFormat,
  cacheKeyWeight,
  cacheValueWeight,
  createWeightedCache,
  MAX_RETAINED_CACHE_WEIGHT,
} from './prepared';

// Bound retention when dynamic messages produce many distinct Intl options.
function formatterCache<T>(create: (options: Record<string, any>) => T) {
  const cache = createWeightedCache<string, T>(100);
  return (options: Record<string, any>): T => {
    const prototype = Object.getPrototypeOf(options);
    if (prototype !== Object.prototype && prototype !== null) {
      return create(options);
    }
    const descriptors = Object.entries(Object.getOwnPropertyDescriptors(options));
    // Let Intl read accessors itself, exactly once and in its specified order.
    if (descriptors.some(([, descriptor]) => !('value' in descriptor))) {
      return create(options);
    }
    const entries = descriptors
      .map(([key, descriptor]) => [key, descriptor.value] as [string, any])
      .filter(([, value]) => value !== undefined);
    // Preserve Intl coercion semantics for non-primitive values and non-finite numbers.
    if (entries.some(([, value]) => !['string', 'number', 'boolean'].includes(typeof value)
      || (typeof value === 'number' && !Number.isFinite(value)))) {
      return create(options);
    }
    let optionWeight = 0;
    for (const [, value] of entries) {
      const valueWeight = cacheValueWeight(value);
      if (valueWeight === undefined) {
        return create(options);
      }
      optionWeight += valueWeight;
    }
    const key = JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const keyWeight = cacheKeyWeight(key);
    if (keyWeight === undefined || keyWeight + optionWeight > MAX_RETAINED_CACHE_WEIGHT) {
      return create(options);
    }
    let formatter = cache.get(key);
    if (!formatter) {
      formatter = create(options);
      cache.set(key, formatter, keyWeight + optionWeight);
    }
    return formatter;
  };
}

export function intlTransformers(locale: string = 'en-GB') {
  const number = formatterCache(options => new Intl.NumberFormat(locale, options));
  const date = formatterCache(options => new Intl.DateTimeFormat(locale, options));
  const plural = formatterCache(options => new Intl.PluralRules(locale, options));
  const relativeTime = formatterCache(options => new Intl.RelativeTimeFormat(locale, options));
  const globalTransformers: Record<string, (value: string, options?: Record<string, any>) => string> = {
    relativeTime(value, { type = 'hour', ...options } = {}) {
      // Calendar units use fixed approximations because the input is a duration.
      const seconds: Record<string, number> = {
        second: 1, minute: 60, hour: 3600, day: 86400, week: 604800,
        month: 2592000, quarter: 7776000, year: 31536000,
      };
      const unit = type.replace(/s$/, '');
      return relativeTime(options).format(Number(value) / 1000 / (seconds[unit] || 1), type);
    },
    date(value, options = {}) {
      const defaults = options.dateStyle || options.timeStyle ? {} : {
        year: 'numeric', month: 'numeric', day: 'numeric',
      };
      return date({ ...defaults, ...options }).format(value as any);
    },
    time(value, options = {}) {
      const defaults = options.dateStyle || options.timeStyle ? {} : {
        hour: 'numeric', minute: 'numeric', second: 'numeric',
      };
      return date({ ...defaults, ...options }).format(value as any);
    },
    plural(value, { zero, one, two, few, many, other, ...options } = {}) {
      const choices: Record<string, string> = { zero, one, two, few, many, other };
      return (choices[plural(options).select(value as any)] ?? other)?.split('#').join(value);
    },
    number(value, options = {}) {
      return number(options).format(value as any);
    },
  };

  preparations.set(globalTransformers.number, options => {
    const format = number(options).format;
    return memoizeFormat(value => format(value));
  });
  for (const kind of ['date', 'time'] as const) {
    preparations.set(globalTransformers[kind], options => {
      const defaults = options.dateStyle || options.timeStyle ? {} : kind === 'date'
        ? { year: 'numeric', month: 'numeric', day: 'numeric' }
        : { hour: 'numeric', minute: 'numeric', second: 'numeric' };
      const format = date({ ...defaults, ...options }).format;
      return memoizeFormat(value => format(value));
    });
  }
  preparations.set(globalTransformers.plural, ({ zero, one, two, few, many, other, ...options }) => {
    const rules = plural(options);
    const choices: Record<string, string> = { zero, one, two, few, many, other };
    const parts: Record<string, string[]> = Object.create(null);
    for (const [category, text] of Object.entries(choices)) {
      if (typeof text === 'string') {
        parts[category] = text.split('#');
      }
    }
    return memoizeFormat(value => {
      const category = rules.select(value);
      const chunks = parts[category] ?? (choices[category] == null ? parts.other : undefined);
      if (chunks) {
        // The common single-marker case needs no temporary join operation.
        // Preserve join's coercion behavior for objects and other input types.
        if (chunks.length === 2 && (typeof value === 'number' || typeof value === 'string')) {
          return chunks[0] + value + chunks[1];
        }
        return chunks.join(value);
      }
      return (choices[category] ?? other)?.split('#').join(value);
    });
  });

  return globalTransformers;
}

export function defaultTransformers() {
  const globalTransformers: Record<string, (value: string, options?: Record<string, any>) => string> = {
    json(value) {
      return JSON.stringify(value);
    },
    select(value, options = {}) {
      return Object.prototype.hasOwnProperty.call(options, value) ? options[value] : options.other;
    },
  };

  const select = globalTransformers.select;
  preparations.set(select, options => {
    const choices = Object.assign(Object.create(null), options);
    return value => {
      if (typeof value !== 'string') {
        return select(value, options);
      }
      const choice = choices[value];
      return choice !== undefined || Object.prototype.hasOwnProperty.call(choices, value) ? choice : options.other;
    };
  });

  return globalTransformers;
}

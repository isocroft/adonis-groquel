## Registering the providers

Register the provider inside `start/app.js`:

```js
const providers = [
  // ...
  '@adonisjs/lucid/providers/LucidProvider',
  '@adonisjs/redis/providers/RedisProvider', // for the redis cache driver
  'adonis-groquel/providers/GroquelProvider'
]
```

Register the ace commands provider in the same file:

```js
const aceProviders = [
  // ...
  'adonis-groquel/providers/GroquelCommandsProvider'
]
```

## Middleware (optional)

To replay responses for retried requests, add the named middleware in `start/kernel.js`:

```js
const namedMiddleware = {
  // ...
  groquel: 'Adonis/Middleware/GroquelIdempotency'
}
```

## Migration

`adonis install` copied a migration for the `groquel_idempotency_keys` table into `database/migrations`. Run it:

```bash
adonis migration:run
```

## Config

The configuration is saved in `config/groquel.js`. Tweak it accordingly.

## Docs

To find out more, read the docs [here](https://github.com/isocroft/adonis-groquel#readme).

# Kit

Librerías para TypeScript (Web y Mobile).

## Organización

`base` agrupa la base común en una única versión, sin dependencias de interfaz visual, de DOM ni de SDKs externos. Sus paquetes conservan responsabilidades independientes:

| Paquete de `base` | Responsabilidad                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errs`            | Clasificación de errores (`AppError`), severidad, detalles, conservación de causas (`wrap`) y resolución de mensajes para el usuario (`resolveMessage`). |
| `env`             | Lectura tipada y validación de variables de entorno (isomórfico para Vite, Expo y Node) y `resolveHostUrl` para el emulador Android.                     |
| `httpcli`         | Cliente HTTP sobre `fetch` con timeout, interceptores (`bearerInterceptor`) y métricas/trazas automáticas.                                               |
| `ids`             | Identificadores UUIDv7 (`uuidv7`).                                                                                                                       |
| `telemetry`       | Funciones de operaciones sobre OpenTelemetry, exportación OTLP/consola y API previa de logs/eventos compatible.                                          |

Las capacidades opcionales se agrupan por dominio con su contrato común en la raíz y un adaptador por plataforma (`web`, `expo`), dependiendo únicamente de `base`:

| Módulo         | Responsabilidad                                                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth`         | Ciclo de vida de tokens JWT, deduplicación de renovaciones concurrentes, interceptor para `httpcli` y contrato `AuthGateway` de proveedores de identidad.                   |
| `auth/web`     | `AuthGateway` para navegador (`createAuthGateway`, `AuthOptions`).                                                                                                          |
| `auth/expo`    | `AuthGateway` para móvil (`createAuthGateway`, `AuthOptions`).                                                                                                              |
| `hooks`        | Primitivas reactivas agnósticas para React (`useDebounce`, `useInterval`, `useAsync`, `useStorage`).                                                                        |
| `kv`           | Contrato clave-valor pequeño (`KVAdapter`), `TypedKV` y `MemoryKVAdapter`.                                                                                                  |
| `kv/web`       | `KVAdapter` persistente para navegador con respaldo en memoria (`createKVAdapter`).                                                                                         |
| `kv/expo`      | `KVAdapter` persistente para móvil (`createKVAdapter`).                                                                                                                     |
| `image`        | Contrato `PreparedImage` (imagen reducida y miniatura) y `fitWithin` para reducir conservando la proporción.                                                                |
| `image/web`    | Reducción en el navegador de un archivo elegido a JPEG con miniatura sobre canvas (`prepareImage`).                                                                         |
| `image/expo`   | Selección de una foto con `expo-image-picker` y reducción a JPEG con miniatura usando `expo-image-manipulator` (`pickImage`).                                               |
| `network`      | Contrato `NetworkMonitor`, `MemoryNetworkMonitor` y hook `useOnline(monitor)`.                                                                                              |
| `network/web`  | Conectividad del navegador (`createNetworkMonitor`, `subscribeOnline`, `useOnline`).                                                                                        |
| `network/expo` | Conectividad del dispositivo (`createNetworkMonitor`, `subscribeOnline`, `useOnline`).                                                                                      |
| `offline/web`  | App web que abre sin red: `registerOfflineShell` y su service worker (`offline/web-worker`, `startShellWorker`). No tiene contrato raíz: solo existe en web.                |
| `offline/vite` | Plugin de Vite (`offlineShell`) que emite ese worker con los archivos del build (`shellManifest`); solo para `vite.config`.                                                 |
| `push`         | Contrato `PushNotifier` (permiso, token del dispositivo, avisos recibidos y tocados), `CodePushUnavailable`, `pushData` y `MemoryPushNotifier`.                             |
| `push/expo`    | Notificaciones push para móvil (`createPushNotifier`, `PushNotifierOptions`): canal Android por defecto, avisos en primer plano y toque que abrió la app.                   |
| `push/web`     | Web Push con FCM (`createPushNotifier`, `isPushSupported`) y su service worker (`push/web-worker`, `startPushWorker`).                                                      |
| `db`           | Contrato asíncrono portable por colección (`CollectionDB`, `DBRecord`, `ListOptions`, `CodeDBUnavailable`, `CodeDBInvalidTransaction`) y `MemoryCollectionDB` para pruebas. |
| `db/web`       | `CollectionDB` para navegador con apertura diferida (`createCollectionDB`, `CollectionDBOptions`).                                                                          |
| `db/expo`      | `CollectionDB` para móvil con apertura diferida (`createCollectionDB`, `CollectionDBOptions`).                                                                              |
| `lock`         | Contrato de bloqueo exclusivo por nombre (`ExclusiveLock`, `LockHandlers`, `CodeLockUnavailable`), `createHandoffLock` y `MemoryExclusiveLock` para pruebas.                |
| `lock/web`     | `ExclusiveLock` entre pestañas del mismo origen sobre Web Locks (`createExclusiveLock`).                                                                                    |

Las rutas de importación son `@s-g-m/ts-kit/base/<paquete>` y `@s-g-m/ts-kit/<módulo>` (o `<módulo>/<plataforma>`). Ningún módulo de Kit depende de las aplicaciones consumidoras ni conoce conceptos de negocio. `archtest` en cada proyecto consumidor verifica estos límites y prohíbe importar los SDK de proveedor fuera de Kit.

Los SDK de proveedor y de plataforma (`react`, `firebase`, `@react-native-firebase/*`, `expo-network`, `expo-notifications`, `expo-sqlite`, `expo-image-picker`, `expo-image-manipulator`) son `peerDependencies` opcionales: la aplicación instala solo los que usa y cada adaptador vive en su propia ruta, así la web no arrastra React Native ni el móvil arrastra APIs de DOM. Kit los instala como dependencias de desarrollo solo para compilar y probar.

### Consumo desde un checkout local

Mientras Kit evoluciona, los proyectos lo instalan con `file:` apuntando al checkout local. Como el enlace es simbólico, los bundlers deben resolver los paquetes compartidos desde la aplicación y no desde `node_modules` de Kit, o cargarían dos copias: en Vite con `resolve.dedupe` (`react`, `react-dom`, `firebase`) y `server.fs.allow` con la ruta de Kit; en Metro agregando Kit a `watchFolders` y redirigiendo en `resolver.resolveRequest` los paquetes compartidos importados desde Kit.

## Uso

### 1. `errs`

`newError(code, message)` crea un error de tipo `INTERNAL` y nivel `ERROR`. Los métodos de clasificación y severidad modifican y devuelven la misma instancia:

```ts
import { newError } from "@s-g-m/ts-kit/base/errs";

const err = newError("TICKET_NOT_FOUND", "Ticket does not exist").notFound().warn();
```

`.wrap(cause)` adjunta la causa subyacente y devuelve `null` cuando recibe `null` o `undefined`. Los errores `AbortError` y `TimeoutError` reclasifican automáticamente el tipo a `TIMEOUT`.

### 2. `env`

```ts
import { string, int, bool, url, required } from "@s-g-m/ts-kit/base/env";

const apiUrl = url("VITE_API_BASE_URL", "http://localhost:8080", import.meta.env);
const timeout = int("VITE_TIMEOUT_MS", 5000, import.meta.env);
const debugMode = bool("VITE_DEBUG", false, import.meta.env);
```

### 3. `httpcli`

```ts
import { newClient } from "@s-g-m/ts-kit/base/httpcli";

const client = newClient({
  baseUrl: "https://api.example.com",
  timeoutMs: 15_000,
});

const items = await client.get<Item[]>("/items", { query: { active: true } });
await client.post("/items", { name: "New item" });
```

Una respuesta no exitosa se lanza como `AppError` con el tipo del status (incluidos `GONE` 410, `PRECONDITION_FAILED` 412, `PRECONDITION_REQUIRED` 428 y `TOO_MANY_REQUESTS` 429). Si el cuerpo es el sobre de error de go-kit (`{ "error": { "code", "message", "details" } }`), el código del servidor pasa a ser el código del `AppError` y `details` conserva solo los detalles internos, así `resolveMessage` resuelve textos por código; con otros cuerpos el código es `CodeHttpClientHttpError`.

### 4. `telemetry`

Inicializar una vez al arrancar la aplicación. No requiere instrumentar pantallas ni repetir llamadas de telemetría alrededor de `httpcli`.

```ts
import { init, success, fromError, measure } from "@s-g-m/ts-kit/base/telemetry";

const telemetry = init({
  serviceName: "support-web",
  environment: "production",
  endpoint: "https://telemetry.example.com",
});

// Only for operations not already instrumented by httpcli.
const stop = measure("cache.refresh");
try {
  await refreshCache();
  success("CACHE_REFRESHED");
} catch (error) {
  fromError(error);
  throw error;
} finally {
  stop();
}

await telemetry.forceFlush();
// Call shutdown only when permanently disposing the runtime.
await telemetry.shutdown();
```

`init` devuelve la misma instancia hasta `shutdown`; `shutdown` y el cierre de `measure` son idempotentes. Antes de inicializar o con `disabled: true`, las operaciones no generan telemetría. Sin `endpoint`, la exportación utiliza consola; con endpoint utiliza OTLP/HTTP JSON y añade `/v1/metrics` y `/v1/traces`. Las métricas se exportan cada 60 segundos por defecto (`exportIntervalMs`); las trazas se agrupan en lotes. La identidad usa `service.name`, `deployment.environment.name` y, opcionalmente, `service.version`. El SDK es compartido por web y React Native y no depende de React ni del DOM; la exportación móvil debe verificarse en una compilación nativa real.

| Función                          | Resultado                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `success(code)`                  | Incrementa `operation.count` con `status=success` y `code`.                                                                                                                                                  |
| `failure(code, type)`            | Incrementa `operation.count` con `status=error`, `code` y `type`.                                                                                                                                            |
| `fromError(error)`               | Usa código/tipo de `AppError`; los errores ordinarios se clasifican como `TELEMETRY_OPERATION_FAILED/INTERNAL`. Con `null` o `undefined` no registra nada.                                                   |
| `measure(operation)`             | Devuelve una función que registra una sola duración en segundos en `operation.duration`.                                                                                                                     |
| `trace(name, callback, parent?)` | Ejecuta una operación dentro de una traza, registra su clasificación de error y conserva el resultado o error original. El callback recibe el contexto para pasarlo explícitamente a operaciones asíncronas. |
| `recordError(span, error)`       | Añade código, tipo y severidad al span y lo marca como fallido, sin exportar mensajes ni detalles.                                                                                                           |

Cada llamada a `httpcli` genera un span cliente `httpcli.request`, un resultado y una duración que incluye lectura del cuerpo e interceptores. Registra método y estado HTTP en la traza. Cuenta errores HTTP, de red, timeout, deserialización e interceptores. No registra URLs, consultas, cabeceras, cuerpos ni textos de errores. Los errores se siguen devolviendo al llamador. El timeout existente limita la espera de las cabeceras; no impone un plazo adicional al consumo del cuerpo.

La propagación de contexto HTTP está desactivada por defecto. `propagationOrigins: ["https://api.example.com"]` permite `traceparent`/`tracestate` únicamente para esos orígenes exactos, después de aplicar los interceptores. Antes de activarla en web, el servidor debe admitir esas cabeceras en CORS. Para conectar una operación manual con una solicitud, pasar el contexto del callback: `trace("save", (context) => client.post("/items", data, { context }))`. No se instala un gestor global de contexto asíncrono ni se instrumenta `fetch` globalmente; las exportaciones OTLP no se contabilizan como solicitudes de negocio.

El Collector web debe admitir CORS y recibir datos mediante un endpoint público controlado; las credenciales privadas del Collector no pertenecen al bundle. `forceFlush` al pasar a segundo plano reduce pérdidas, pero no garantiza entrega cuando el navegador o sistema termina el proceso abruptamente. Esta base no incorpora captura global de crashes, Web Vitals, FPS ni reproducción de sesiones.

`Logger`, `Telemetry`, `defaultTelemetry` y sus sinks se conservan por compatibilidad y mantienen su comportamiento previo; no exportan automáticamente por OTLP. Para métricas de operaciones usar las funciones anteriores. `metricReader` y `spanExporter` aceptan componentes estándar de OpenTelemetry para pruebas o integración avanzada, sin adaptadores propios.

`newClient({ interceptors: { request: [bearerInterceptor(getToken)] } })` agrega `Authorization: Bearer <token>` cuando `getToken` devuelve un token. Los fallos de red se clasifican como `SERVICE_UNAVAILABLE` (`HTTP_CLIENT_NETWORK_ERROR`), igual que un servidor caído; los timeouts como `TIMEOUT`.

### Mensajes para el usuario

Kit resuelve el mensaje; la aplicación define los textos y su idioma:

```ts
import { ErrorTypes, resolveMessage } from "@s-g-m/ts-kit/base/errs";

const text = resolveMessage(error, {
  byCode: { AUTH_SIGN_IN_CANCELLED: "Cancelaste el inicio de sesión." },
  byType: { [ErrorTypes.ServiceUnavailable]: "No hay conexión." },
  fallback: "Algo salió mal.",
});
```

Busca primero por código de `AppError`, luego por tipo y por último usa `fallback`; un error que no es `AppError` recibe `fallback`.

### 5. `kv`

```ts
import { TypedKV } from "@s-g-m/ts-kit/kv";
import { createKVAdapter } from "@s-g-m/ts-kit/kv/web";
// En móvil: import { createKVAdapter } from "@s-g-m/ts-kit/kv/expo";

const kv = new TypedKV({ adapter: createKVAdapter(), prefix: "app" });
kv.set("theme", "dark");
```

### 6. `auth` y `hooks`

```ts
import { AuthManager } from "@s-g-m/ts-kit/auth";
import { useDebounce, useAsync, useStorage } from "@s-g-m/ts-kit/hooks";
```

### 7. Proveedores de identidad (`auth/web`, `auth/expo`)

`createAuthGateway({ projectId, apiKey, authDomain, emulatorUrl })` (`@s-g-m/ts-kit/auth/web`) y `createAuthGateway({ emulatorUrl })` (`@s-g-m/ts-kit/auth/expo`) devuelven un `AuthGateway` (`onUserChanged`, `signIn("google" | "apple")`, `signOut`, `getIdToken`). El adaptador persiste y renueva la sesión. `signIn` rechaza con `AUTH_SIGN_IN_CANCELLED` (ventana cerrada por el usuario, nivel `WARN`), `AUTH_SIGN_IN_UNAVAILABLE` o `AUTH_SIGN_IN_FAILED`, con la causa original en `cause`. En nativo, el login de Google y Apple todavía no está integrado: solo funciona con el emulador local de Auth.

### 8. `network`, `push`, `image`, `db`, `lock` y `offline`

- **`network`:** `createNetworkMonitor()`, `useOnline()` (`undefined` hasta la primera lectura) y `subscribeOnline(listener)` comparten la misma firma en `@s-g-m/ts-kit/network/web` y `@s-g-m/ts-kit/network/expo`. En código compartido usar `NetworkMonitor` y `MemoryNetworkMonitor` desde `@s-g-m/ts-kit/network`.
- **`push`:** `createPushNotifier(options?)` (`@s-g-m/ts-kit/push/expo`) devuelve un `PushNotifier` (`permission`, `requestPermission`, `deviceToken`, `deleteToken`, `onTokenChange`, `onReceive`, `onOpen`). En código compartido y pruebas usar `PushNotifier` y `MemoryPushNotifier` desde `@s-g-m/ts-kit/push`.
  - **Web** (`@s-g-m/ts-kit/push/web`): `createPushNotifier({ projectId, apiKey, appId, messagingSenderId, vapidKey, workerUrl })` implementa el mismo contrato y devuelve `undefined` si el navegador no soporta Web Push o falta un valor. La aplicación sirve en `workerUrl` un script clásico en la raíz del mismo origen que llama a `startPushWorker()` (`@s-g-m/ts-kit/push/web-worker`). Kit lo registra con el alcance propio `/ts-kit-push/`, que no controla páginas, así convive con el worker de `offline/web`, registrado en `/`. Al tocar un aviso entrega los datos a una pestaña que pueda navegar o abre otra; `canOpen` excluye las que no deben moverse. Crearlo antes de que el router lea la URL (consume el toque que abrió la ventana) y llamar a `requestPermission` desde un gesto del usuario; `deviceToken` falla con `PUSH_UNAVAILABLE` sin permiso. Los avisos en primer plano se muestran como notificación del sistema y la rotación del token se comprueba al volver a la pestaña.
- **`image`:** `prepareImage(file)` (`@s-g-m/ts-kit/image/web`) y `pickImage()` (`@s-g-m/ts-kit/image/expo`) devuelven `PreparedImage` (`@s-g-m/ts-kit/image`) en JPEG con su miniatura.
- **`db`:** `createCollectionDB({ name, collections })` (`@s-g-m/ts-kit/db/web`) y `createCollectionDB({ name })` (`@s-g-m/ts-kit/db/expo`) implementan el mismo contrato asíncrono `CollectionDB` (`get`, `put`, `delete`, `list`, `count`, `clear`, `transaction`) con apertura diferida y reintento tras fallo; en pruebas usar `MemoryCollectionDB` (`@s-g-m/ts-kit/db`). `list` ordena por clave y admite `{ limit }`. `uuidv7` necesita en React Native un polyfill de `crypto.getRandomValues`, como `react-native-get-random-values`.
- **`lock`:** `createExclusiveLock()` (`@s-g-m/ts-kit/lock/web`) devuelve un `ExclusiveLock`: `acquire(name, { onAcquired, onBusy, onError })` retorna la función que libera el bloqueo o abandona la fila. El navegador lo libera al cerrar la pestaña y lo recibe la siguiente en espera. Sin Web Locks (contexto no seguro) no se concede y se informa `LOCK_UNAVAILABLE`. `createHandoffLock(lock)` retiene el bloqueo cuando se libera y se vuelve a pedir en la misma tarea (una pantalla reemplaza a otra), para que no lo gane quien espera. En código compartido y pruebas usar `@s-g-m/ts-kit/lock`.
- **`offline`:** `registerOfflineShell(url)` (`@s-g-m/ts-kit/offline/web`) registra para todo el origen un script que llama a `startShellWorker({ version, files, immutable, bypass })` (`@s-g-m/ts-kit/offline/web-worker`) con los archivos del build. `offlineShell({ fileName, bypass, exclude, bundle })` (`@s-g-m/ts-kit/offline/vite`) calcula ese manifiesto en el build de Vite y emite el script que devuelve `bundle`, que la aplicación empaqueta con su propio Vite (Kit no lo importa, para no cargar dos versiones). Las navegaciones van primero a la red (4 s) y sin ella responden la página precacheada; solo se cachean los archivos del manifiesto, nunca respuestas de la API. Una versión nueva toma el control sin recargar pestañas y conserva los archivos de la anterior.

#### Transacciones de `db`

```ts
await db.transaction(["events", "meta"], async (tx) => {
  const next = (await tx.get<number>("meta", "next")) ?? 1;
  await tx.put("events", String(next), event);
  await tx.put("meta", "next", next + 1);
});
```

- Se aplica todo o nada: un rechazo de la función o de cualquier operación (aunque se capture) revierte los cambios. La promesa resuelve solo con los datos confirmados, así los errores de escritura (cuota, disco) llegan al llamador.
- No se intercalan con otras escrituras, por lo que leer, modificar y escribir es seguro. En `db/web` también entre pestañas; en `db/expo` entre instancias del mismo nombre dentro de la aplicación.
- Dentro de la función usar solo `tx` (llamar a `db` la bloquea) y no esperar nada ajeno a sus operaciones (red, temporizadores): IndexedDB confirma la transacción en cuanto no tiene solicitudes pendientes.
- Solo se puede acceder a las colecciones declaradas.

## Estilo de pruebas

Todos los tests de `ts-kit` mantienen un único archivo `<paquete>.test.ts` por módulo:
- Constantes de prueba al inicio del archivo y helpers al final.
- Casos equivalentes agrupados en tablas `tests` con nombres descriptivos.
- Aserciones explícitas verificando código (`code`), categoría (`type`) y severidad (`level`) en errores de `errs`.

## Verificación

Biome formatea y revisa el código con la misma configuración que los frontends que consumen Kit; la regla de hooks de React se desactiva en `base/` y `auth/`, donde métodos como `useRequestInterceptor` no son hooks.

```bash
npm run format                # formatea y aplica correcciones seguras
npm run lint && npm test      # Biome, typecheck y pruebas
```

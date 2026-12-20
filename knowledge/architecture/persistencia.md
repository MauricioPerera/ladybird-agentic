---
type: 'Architecture'
title: 'Persistencia de sesiones y almacenes'
description: 'Condiciones y límites de persistencia, aislamiento y limpieza.'
tags: ['kdd', 'ladybird', 'persistencia']
---

# Persistencia del navegador

## Sesiones y almacenes

Esta descripción corresponde a la revisión `833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc`. Una sesión de navegación tiene su propio backend IndexedDB, creado con el almacén de la sesión si existe y en memoria si no existe. El registro elimina el backend al destruir la sesión. La clave de almacenamiento delimita los datos dentro del almacén. Ver [Libraries/LibWebView/IndexedDBRegistry.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/IndexedDBRegistry.cpp#L19-L34) y [Libraries/LibWebView/BrowsingSession.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/BrowsingSession.cpp#L23-L42).

## Perfil principal

En el perfil principal, con SQL habilitado y esquemas compatibles, IndexedDB se conecta a disco salvo en ejecución headless, WebDriver o registro de estadísticas, que podrían compartir perfil. El modo aplicación impide persistir la sesión de pestañas, pero no figura en esa condición de IndexedDB. La restauración de pestañas y la persistencia del almacén son decisiones distintas. Ver [Libraries/LibWebView/Application.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L2937-L3017) y [Libraries/LibWebView/Application.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L3027-L3040).

## Contenedores y perfiles privados

Un contenedor ordinario usa una base bajo `Containers/<id>` del perfil. Su IndexedDB se habilita cuando `m_persists_sessions` está activo y la base y las migraciones son utilizables. Un contenedor efímero usa almacenes en memoria y no recibe un almacén IndexedDB. La sesión privada crea su propio recipiente de cookies sin almacenamiento persistente. El fallo al abrir un contenedor deja sus almacenes en memoria. Ver [Libraries/LibWebView/Application.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L2165-L2270) y [Libraries/LibWebView/BrowsingSession.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/BrowsingSession.cpp#L32-L42).

## Cookies

Las cookies de un almacén persistente se cargan al iniciar y se sincronizan periódicamente. Al destruir el recipiente se fuerza una sincronización. La expiración y atributos, incluida la partición, afectan su uso. Una interrupción antes de sincronizar puede dejar cambios sin guardar. El indicador de persistencia de una cookie no equivale por sí solo a una garantía de restauración. Ver [Libraries/LibWebView/CookieJar.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/CookieJar.cpp#L144-L190) y [Libraries/LibWebView/CookieJar.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/CookieJar.cpp#L236-L270).

## Limpieza

La limpieza IndexedDB busca claves escritas desde el instante indicado y elimina por clave de almacenamiento, también las filas de ejecuciones anteriores. Un fallo de borrado se registra y puede dejar datos. La operación no es una limpieza selectiva de una sola base dentro de esa clave. Ver [Libraries/LibWebView/IndexedDBRegistry.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/IndexedDBRegistry.cpp#L99-L133) y [Libraries/LibWebView/IndexedDBStore.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/IndexedDBStore.cpp#L43-L58).

## Migraciones y fallos

La base principal comprueba las versiones de todos sus almacenes antes de aplicar migraciones. Si alguno es demasiado nuevo se evita usar el archivo para persistir esa sesión. Una carrera durante la migración también puede provocar la caída a memoria después de que otro almacén ya haya migrado. Los errores propagados por `TRY` no deben confundirse con el resultado de versión incompatible. Ver [Libraries/LibWebView/Application.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/Application.cpp#L2943-L3006). La carga de IndexedDB puede fallar y el código lo registra en [Libraries/LibWebView/IndexedDBStore.cpp](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Libraries/LibWebView/IndexedDBStore.cpp#L74-L125).

## Límites y pruebas

Los datos en disco pueden permitir recuperar estado tras reiniciar si se conserva y abre el mismo perfil con condiciones compatibles. Estas fuentes no prueban que WhatsApp mantenga autenticación, que una pestaña se restaure ni que un servicio remoto acepte la sesión. No acreditan recuperación tras caída abrupta ni el estado de ninguna instalación concreta.

Las pruebas originales incluyen [Tests/LibWeb/Text/input/cookie-change-events-skip-other-partitions.html](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWeb/Text/input/cookie-change-events-skip-other-partitions.html#L1-L10) y [Tests/LibWeb/Crash/IndexedDB/many-open-requests.html](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWeb/Crash/IndexedDB/many-open-requests.html#L1-L10). Son referencias al conjunto nativo, no pruebas ejecutadas aquí. El control offline `test_persistence.py` ejecuta el SQL del esquema y consultas originales con SQLite y comprueba rutas relevantes. No ejecuta el navegador compilado.

Las pruebas nativas de IndexedDB usan una base en memoria. `rows_outlive_the_store_that_wrote_them` comprueba que las filas sobreviven al objeto almacén, no al proceso. `deleting_an_object_store_or_a_database_drops_its_rows` comprueba borrado selectivo. `newer_indexed_db_schema_reports_database_too_new` verifica el rechazo de versión y `clearing_site_data_finds_and_deletes_the_storage_keys_written_since` comprueba el filtro temporal y la eliminación por clave. `a_durable_write_is_stored_like_any_other` verifica la escritura durable en esa base. [Casos IndexedDB](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestIndexedDBStore.cpp#L61-L165).

`cookies_round_trip_on_fresh_database` verifica guardar y recuperar cookies. `unversioned_cookie_table_is_stamped_and_preserved` cubre datos previos y `newer_cookie_schema_reports_database_too_new` cubre una versión posterior. Los casos de partición y host distinguen claves. [Casos de cookies](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestCookieJar.cpp#L29-L54) · [Migración](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestCookieJar.cpp#L159-L211) · [Partición y host](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestCookieJar.cpp#L212-L295).

`temporary_profiles_are_unique_and_removed` verifica identidades distintas y eliminación al destruir los perfiles. `profile_databases_are_isolated` comprueba aislamiento y reapertura de cookies, HSTS y almacenamiento local. [Perfiles temporales](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestProfile.cpp#L168-L190) · [Bases por perfil](https://github.com/MauricioPerera/ladybird-agentic/blob/833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc/Tests/LibWebView/TestProfile.cpp#L211-L291). Estas pruebas se citan como evidencia de código y no se ejecutaron en este trabajo.

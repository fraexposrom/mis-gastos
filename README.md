# Mis Gastos

Libreta de gastos personal: apunta cada gasto en dos toques, mira cuánto llevas frente a tu presupuesto y tus ingresos, y recibe el cierre de cada mes y de cada año.

Este repositorio es **solo la aplicación**. No contiene ningún dato tuyo: los gastos se guardan en el repositorio privado `mis-gastos-datos`, en el archivo `gastos.json`.

## Qué hace

- Apuntar gastos, ingresos y retiradas de efectivo con el botón **+**: importe, concepto, categoría, forma de pago y fecha. Los conceptos que más usas aparecen como sugerencias y rellenan solos la categoría y la forma de pago; la app recuerda la última categoría.
- Cuatro pestañas: **Inicio** (resumen del mes, recibos por confirmar, próximos cargos y categorías), **Movimientos** (buscar y filtrar), **Informes** (resúmenes y exportación) y **Ajustes**.
- Editar cualquier movimiento y deshacer un alta o un borrado.
- Gastos e ingresos fijos que se apuntan solos: cada mes, cada 2, 3, 4 o 6 meses o una vez al año. Los de importe variable (luz, agua) se apuntan con el importe aproximado y piden confirmación.
- Previsión a fin de mes que separa los fijos del gasto variable y cuenta los ingresos fijos que aún no han llegado.
- Retiradas de efectivo que no cuentan como gasto.
- Categorías propias, presupuesto total mensual y anual, y presupuesto por categoría al mes o al año.
- Cierre de cada mes y de cada año.
- Del 1 al 7 de enero, un aviso en todas las pantallas para descargar el Excel del año anterior. Se cierra con la cruz y no vuelve a salir ese año en ningún dispositivo.
- Exportar a Excel con gráficos o a CSV, e importar CSV (de esta app, de la versión de Claude o un extracto sencillo del banco).
- Funciona sin conexión: lo que apuntes se sube a GitHub cuando vuelva la red.

## Archivos

| Archivo | Para qué sirve |
|---|---|
| `index.html` | La página de la app |
| `app.js` | Toda la lógica, incluida la sincronización con GitHub |
| `estilos.css` | El aspecto |
| `sw.js` | Permite abrir la app sin conexión |
| `manifest.webmanifest` | Nombre e icono al instalarla en el móvil |
| `iconos/` | El logo y los iconos |

## Privacidad

El token de GitHub se guarda solo en el navegador de cada dispositivo y se envía únicamente a `api.github.com`. La app no usa ningún otro servidor.

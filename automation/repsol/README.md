# Avisos de luz de Sierra Blanca

El script revisa Gmail una vez al día, consulta el sumatorio por planta y envía al destinatario configurado un correo con un texto para copiar a WhatsApp. Registra el aviso en Google Sheets. La diferencia se calcula sobre los kWh facturados y queda pendiente de asignar. El resultado se presenta como provisional por la cobertura de las estadísticas.

## Activación

1. Genera un token hexadecimal aleatorio de 32 bytes. Guarda su SHA-256 hexadecimal como secreto de producción `BILLING_SUMMARY_TOKEN_SHA256` en Vercel y despliega la versión que incorpora el acceso de solo lectura al sumatorio. Guarda el token original en Apps Script. Usa un token distinto al del puente y al de sesión.
2. Crea una hoja privada y un proyecto de Apps Script. Copia `Code.gs` y `appsscript.json` al proyecto. Para editar el manifiesto desde el navegador, habilita su visualización en la configuración del proyecto. Si usas un proyecto de Google Cloud propio, habilita también la API de Gmail en él.
3. En Propiedades del script, configura `REMITENTE` con el correo que reenvía las facturas, `TITULAR` con el nombre que figura en el resumen, `DESTINATARIO` con el correo que recibe los avisos, `HOJA_ID` con el ID de la hoja y `TOKEN_SUMARIO` con el token original.
4. Ejecuta `probarUltimaFactura`, autoriza el proyecto en tu cuenta y comprueba el correo de prueba. Luego ejecuta `instalarRevisionDiaria`. La revisión se programa en la franja de las 09:00 de Madrid y empieza con los correos recibidos a partir de la instalación.

La hoja usa «Envío por verificar» para una ejecución interrumpida durante el envío. Comprueba el correo enviado antes de repetir el aviso. Una nueva factura del mismo periodo con un importe o consumo diferente se registra por separado para revisión. Elimina o sustituye el hash de Vercel y vuelve a desplegar para revocar o cambiar el token.

Pruebas locales desde la raíz del repositorio

```shell
node --test automation/repsol/reparto.test.js
```

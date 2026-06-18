public with sharing class ExcelDataImportNotification {
  @AuraEnabled
  public static void sendSuccessEmail() {
    try {
      // * Se construye el correo al usuario actual para confirmar la importación.
      Messaging.SingleEmailMessage mail = new Messaging.SingleEmailMessage();
      String currentUserEmail = UserInfo.getUserEmail();

      // ? El mensaje usa el correo del usuario activo como destinatario único.
      mail.setToAddresses(new List<String>{ currentUserEmail });
      mail.setSubject(
        'Notificación de Importación: Carga Exitosa en Datatable'
      );
      mail.setPlainTextBody(
        'Hola,\n\nTu archivo Excel ha sido procesado de manera asíncrona en el navegador y los datos se han cargado exitosamente en el Lightning Datatable.\n\nSaludos,\nSistema Salesforce'
      );

      Messaging.sendEmail(new List<Messaging.SingleEmailMessage>{ mail });
    } catch (Exception e) {
      // ! Si el correo falla, se eleva como error manejado para el flujo LWC/Apex.
      throw new AuraHandledException(
        'Error enviando el correo de confirmación: ' + e.getMessage()
      );
    }
  }
}

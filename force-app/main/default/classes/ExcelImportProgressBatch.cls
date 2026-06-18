global with sharing class ExcelImportProgressBatch implements Database.Batchable<Integer>, Database.Stateful {
  private Id contentVersionId;
  private Integer totalChunks;

  global ExcelImportProgressBatch(Id contentVersionId, Integer totalChunks) {
    // * Guarda el archivo origen y normaliza el total de chunks a un mínimo de 1.
    this.contentVersionId = contentVersionId;
    this.totalChunks = Math.max(1, totalChunks);
  }

  global Iterable<Integer> start(Database.BatchableContext bc) {
    // * Genera una lista de índices que representa cada chunk del proceso.
    List<Integer> chunks = new List<Integer>();
    for (Integer i = 0; i < totalChunks; i++) {
      chunks.add(i);
    }
    return chunks;
  }

  global void execute(Database.BatchableContext bc, List<Integer> scope) {
    // * Verifica que el archivo siga disponible y sea legible durante el batch.
    // ? Este batch modela el esqueleto asíncrono del pipeline sin bloquear UI.
    ContentVersion cv = [
      SELECT Id, Title, FileType, ContentSize
      FROM ContentVersion
      WHERE Id = :contentVersionId
      LIMIT 1
    ];
    if (cv.ContentSize == null || cv.ContentSize <= 0) {
      throw new AuraHandledException('Archivo inválido o vacío.');
    }
  }

  global void finish(Database.BatchableContext bc) {
    // * Al finalizar, dispara la notificación de éxito al usuario.
    ExcelDataImportNotification.sendSuccessEmail();
  }
}

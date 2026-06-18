public with sharing class ExcelImportAsyncController {
  // * Respuesta al iniciar importaciones desde archivo o CSV convertido.
  public class StartResponse {
    @AuraEnabled
    public String jobId;
    @AuraEnabled
    public String contentDocumentId;
    @AuraEnabled
    public String status;
    @AuraEnabled
    public Integer progress;
    @AuraEnabled
    public String message;
  }

  // * Estado de ejecución del job asíncrono.
  public class StatusResponse {
    @AuraEnabled
    public String jobId;
    @AuraEnabled
    public String status;
    @AuraEnabled
    public Integer progress;
    @AuraEnabled
    public Integer processedChunks;

    @AuraEnabled
    public Integer totalChunks;
    @AuraEnabled
    public String message;
  }

  // * Preview local o server-side normalizada para el LWC.
  public class PreviewResponse {
    @AuraEnabled
    public List<String> columns;
    @AuraEnabled
    public List<Map<String, Object>> rows;
    @AuraEnabled
    public String message;
  }

  // * Estructura de respuesta para mostrar la tabla de Custom Metadata.
  public class MetadataTableResponse {
    @AuraEnabled
    public List<String> columns;
    @AuraEnabled
    public List<Map<String, Object>> rows;
    @AuraEnabled
    public Integer totalRecords;
  }

  // * Resultado del upsert hacia Custom Metadata.
  public class UpsertMetadataResponse {
    @AuraEnabled
    public Integer insertedCount;
    @AuraEnabled
    public Integer updatedCount;
    @AuraEnabled
    public String message;
    @AuraEnabled
    public String deployRequestId;
  }

  // * Página de CSV para navegación server-side.
  public class CsvPageResponse {
    @AuraEnabled
    public List<String> columns;
    @AuraEnabled
    public List<Map<String, Object>> rows;
    @AuraEnabled
    public Integer totalRecords;
    @AuraEnabled
    public Integer pageNumber;
    @AuraEnabled
    public Integer pageSize;
    @AuraEnabled
    public Integer totalPages;
  }

  // * Respuesta mínima al iniciar la subida por chunks.
  public class ChunkUploadInitResponse {
    @AuraEnabled
    public String uploadSessionId;
  }

  // ? Validación auxiliar para búsquedas de Account por claves importadas.
  public class AccountLookupValidationResponse {
    @AuraEnabled
    public List<String> matchedKeys;
    @AuraEnabled
    public List<String> missingKeys;
    @AuraEnabled
    public Integer createdCount;
  }

  @AuraEnabled
  public static StartResponse startImport(Id contentDocumentId) {
    // ! No se puede iniciar sin un ContentDocument válido.
    if (contentDocumentId == null) {
      throw new AuraHandledException('No se recibió un archivo para procesar.');
    }

    ContentVersion cv = [
      SELECT Id, Title, FileType, ContentSize
      FROM ContentVersion
      WHERE ContentDocumentId = :contentDocumentId AND IsLatest = TRUE
      LIMIT 1
    ];

    Integer chunkSizeBytes = 512000;
    Integer totalChunks = Math.max(
      1,
      (Integer) Math.ceil((Decimal) cv.ContentSize / chunkSizeBytes)
    );

    Id jobId = Database.executeBatch(
      new ExcelImportProgressBatch(cv.Id, totalChunks),
      1
    );

    StartResponse response = new StartResponse();
    response.jobId = (String) jobId;
    response.contentDocumentId = (String) contentDocumentId;
    response.status = 'Queued';
    response.progress = 0;
    response.message = 'Importación encolada. Puedes consultar el avance en esta pantalla.';
    return response;
  }

  @AuraEnabled
  public static StartResponse startImportFromCsv(
    String csvContent,
    String fileName
  ) {
    // * Si llega CSV vacío, el flujo debe detenerse de inmediato.
    if (String.isBlank(csvContent)) {
      throw new AuraHandledException(
        'No se recibió contenido CSV para procesar.'
      );
    }

    String finalName = String.isBlank(fileName)
      ? 'converted-upload.csv'
      : fileName;
    if (!finalName.toLowerCase().endsWith('.csv')) {
      finalName += '.csv';
    }

    ContentVersion cv = new ContentVersion();
    cv.Title = finalName.replace('.csv', '');
    cv.PathOnClient = finalName;
    cv.VersionData = Blob.valueOf(csvContent);
    insert cv;

    ContentVersion insertedVersion = [
      SELECT Id, ContentDocumentId
      FROM ContentVersion
      WHERE Id = :cv.Id
      LIMIT 1
    ];
    return startImport(insertedVersion.ContentDocumentId);
  }

  @AuraEnabled
  public static ChunkUploadInitResponse initChunkedCsvUpload() {
    // * Se genera un identificador de sesión corto y aleatorio para agrupar chunks.
    ChunkUploadInitResponse response = new ChunkUploadInitResponse();
    response.uploadSessionId = EncodingUtil.convertToHex(
        Crypto.generateDigest(
          'SHA-256',
          Blob.valueOf(
            UserInfo.getUserId() +
              '-' +
              String.valueOf(Datetime.now().getTime())
          )
        )
      )
      .substring(0, 20);
    return response;
  }

  @AuraEnabled
  public static void uploadCsvChunk(
    String uploadSessionId,
    Integer chunkIndex,
    String chunkContent
  ) {
    // ! Cada parámetro debe estar presente para evitar chunks huérfanos.
    if (String.isBlank(uploadSessionId)) {
      throw new AuraHandledException('uploadSessionId es requerido.');
    }
    if (chunkIndex == null || chunkIndex < 0) {
      throw new AuraHandledException('chunkIndex inválido.');
    }
    if (chunkContent == null) {
      throw new AuraHandledException('chunkContent vacío.');
    }

    String title = buildChunkTitle(uploadSessionId, chunkIndex);
    ContentVersion cv = new ContentVersion();
    cv.Title = title;
    cv.PathOnClient = title + '.part';
    cv.VersionData = Blob.valueOf(chunkContent);
    insert cv;
  }

  @AuraEnabled
  public static StartResponse finalizeChunkedCsvUpload(
    String uploadSessionId,
    String fileName
  ) {
    // * El ensamblado final depende de que exista una sesión válida.
    if (String.isBlank(uploadSessionId)) {
      throw new AuraHandledException('uploadSessionId es requerido.');
    }

    String chunkTitlePrefix = 'TMPCSV_' + uploadSessionId + '_';
    List<ContentVersion> chunkVersions = [
      SELECT Id, Title, VersionData, ContentDocumentId
      FROM ContentVersion
      WHERE IsLatest = TRUE AND Title LIKE :chunkTitlePrefix + '%'
      ORDER BY Title ASC
    ];

    if (chunkVersions.isEmpty()) {
      throw new AuraHandledException(
        'No se encontraron chunks para ensamblar el CSV.'
      );
    }

    List<String> sb = new List<String>();
    for (ContentVersion chunk : chunkVersions) {
      sb.add(chunk.VersionData.toString());
    }

    StartResponse response = startImportFromCsv(String.join(sb, ''), fileName);

    // Cleanup de chunks temporales para no consumir storage.
    Set<Id> tempDocIds = new Set<Id>();
    for (ContentVersion chunk : chunkVersions) {
      tempDocIds.add(chunk.ContentDocumentId);
    }
    if (!tempDocIds.isEmpty()) {
      delete [SELECT Id FROM ContentDocument WHERE Id IN :tempDocIds];
    }
    return response;
  }

  @AuraEnabled(cacheable=false)
  public static StatusResponse getImportStatus(String jobId) {
    // ? Sin JobId no hay nada que consultar.
    if (String.isBlank(jobId)) {
      throw new AuraHandledException('JobId vacío.');
    }

    AsyncApexJob job = [
      SELECT Id, Status, JobItemsProcessed, TotalJobItems, NumberOfErrors
      FROM AsyncApexJob
      WHERE Id = :jobId
      LIMIT 1
    ];

    Integer totalItems = Math.max(1, Integer.valueOf(job.TotalJobItems));
    Integer processedItems = Integer.valueOf(job.JobItemsProcessed);
    Integer progress = Integer.valueOf(
      Math.floor(((Decimal) processedItems / totalItems) * 100)
    );
    if (job.Status == 'Completed') {
      progress = 100;
    }

    StatusResponse response = new StatusResponse();
    response.jobId = (String) job.Id;
    response.status = job.Status;
    response.progress = progress;
    response.processedChunks = processedItems;
    response.totalChunks = totalItems;
    response.message = buildStatusMessage(
      job.Status,
      progress,
      processedItems,
      totalItems,
      Integer.valueOf(job.NumberOfErrors)
    );
    return response;
  }

  private static String buildStatusMessage(
    String status,
    Integer progress,
    Integer processed,
    Integer total,
    Integer errors
  ) {
    // * Traduce el estado de AsyncApexJob a un mensaje legible para el usuario.
    if (status == 'Completed') {
      return 'Proceso completado en servidor.';
    }
    if (status == 'Failed' || status == 'Aborted') {
      return 'El proceso terminó con error. Revisa AsyncApexJob para más detalle.';
    }
    return 'Procesando en servidor: ' +
      progress +
      '% (' +
      processed +
      '/' +
      total +
      ' chunks), errores: ' +
      errors +
      '.';
  }

  @AuraEnabled(cacheable=false)
  public static PreviewResponse getPreviewData(
    Id contentDocumentId,
    Integer maxRows
  ) {
    // ! La vista previa server-side solo aplica a archivos CSV válidos.
    if (contentDocumentId == null) {
      throw new AuraHandledException(
        'No se recibió ContentDocumentId para preview.'
      );
    }

    Integer safeMaxRows = (maxRows == null ||
      maxRows <= 0)
      ? 500
      : Math.min(maxRows, 2000);
    ContentVersion cv = [
      SELECT Id, FileType, VersionData
      FROM ContentVersion
      WHERE ContentDocumentId = :contentDocumentId AND IsLatest = TRUE
      LIMIT 1
    ];

    if (cv.FileType != 'CSV') {
      throw new AuraHandledException(
        'La vista previa server-side actualmente está habilitada para CSV.'
      );
    }

    String csv = cv.VersionData.toString();
    List<String> lines = csv.split('\\r?\\n');
    if (lines.isEmpty()) {
      throw new AuraHandledException('El archivo CSV está vacío.');
    }

    List<String> headers = parseCsvLine(lines[0]);
    List<Map<String, Object>> outputRows = new List<Map<String, Object>>();

    Integer rowLimit = Math.min(lines.size() - 1, safeMaxRows);
    for (Integer i = 1; i <= rowLimit; i++) {
      if (String.isBlank(lines[i])) {
        continue;
      }
      List<String> values = parseCsvLine(lines[i]);
      Map<String, Object> row = new Map<String, Object>();
      row.put('id', 'srv-' + i);
      for (Integer h = 0; h < headers.size(); h++) {
        String key = headers[h];
        String value = h < values.size() ? values[h] : '';
        row.put(key, value);
      }
      outputRows.add(row);
    }

    PreviewResponse response = new PreviewResponse();
    response.columns = headers;
    response.rows = outputRows;
    response.message = 'Vista previa cargada desde servidor.';
    return response;
  }

  private static List<String> parseCsvLine(String line) {
    // * Parser simple con soporte para comillas dobles y comas internas.
    // TODO: extraer este parser a una clase utilitaria si el CSV se reutiliza en más flujos.
    List<String> values = new List<String>();
    if (line == null) {
      return values;
    }

    String current = '';
    Boolean inQuotes = false;
    for (Integer i = 0; i < line.length(); i++) {
      String ch = line.substring(i, i + 1);
      if (ch == '"') {
        if (
          inQuotes &&
          i + 1 < line.length() &&
          line.substring(i + 1, i + 2) == '"'
        ) {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch == ',' && !inQuotes) {
        values.add(current);
        current = '';
      } else {
        current += ch;
      }
    }
    values.add(current);
    return values;
  }

  private static String buildChunkTitle(
    String uploadSessionId,
    Integer chunkIndex
  ) {
    // * El nombre ordinal mantiene los chunks ordenados al recomponer el CSV.
    return 'TMPCSV_' +
      uploadSessionId +
      '_' +
      String.valueOf(chunkIndex).leftPad(6, '0');
  }

  @AuraEnabled(cacheable=false)
  public static CsvPageResponse getCsvPage(
    Id contentDocumentId,
    Integer pageNumber,
    Integer pageSize
  ) {
    // ? La paginación server-side evita cargar CSV grandes completos en memoria del cliente.
    if (contentDocumentId == null) {
      throw new AuraHandledException(
        'No se recibió ContentDocumentId para paginación.'
      );
    }

    Integer safePageSize = (pageSize == null ||
      pageSize <= 0)
      ? 200
      : Math.min(pageSize, 1000);
    Integer safePageNumber = (pageNumber == null ||
      pageNumber <= 0)
      ? 1
      : pageNumber;

    ContentVersion cv = [
      SELECT Id, FileType, VersionData
      FROM ContentVersion
      WHERE ContentDocumentId = :contentDocumentId AND IsLatest = TRUE
      LIMIT 1
    ];
    if (cv.FileType != 'CSV') {
      throw new AuraHandledException(
        'La paginación server-side está habilitada para CSV.'
      );
    }

    String csv = cv.VersionData.toString();
    List<String> lines = csv.split('\\r?\\n');
    if (lines.size() <= 1) {
      throw new AuraHandledException('El archivo CSV no tiene filas de datos.');
    }

    List<String> headers = parseCsvLine(lines[0]);
    Integer totalRecords = lines.size() - 1;
    Integer totalPages = Math.max(
      1,
      Integer.valueOf(Math.ceil((Decimal) totalRecords / safePageSize))
    );
    if (safePageNumber > totalPages) {
      safePageNumber = totalPages;
    }

    Integer startRow = ((safePageNumber - 1) * safePageSize) + 1;
    Integer endRow = Math.min(startRow + safePageSize - 1, lines.size() - 1);

    List<Map<String, Object>> outputRows = new List<Map<String, Object>>();
    for (Integer i = startRow; i <= endRow; i++) {
      if (String.isBlank(lines[i])) {
        continue;
      }
      List<String> values = parseCsvLine(lines[i]);
      Map<String, Object> row = new Map<String, Object>();
      row.put('id', 'srv-' + i);
      for (Integer h = 0; h < headers.size(); h++) {
        String key = headers[h];
        String value = h < values.size() ? values[h] : '';
        row.put(key, value);
      }
      outputRows.add(row);
    }

    CsvPageResponse response = new CsvPageResponse();
    response.columns = headers;
    response.rows = outputRows;
    response.totalRecords = totalRecords;
    response.pageNumber = safePageNumber;
    response.pageSize = safePageSize;
    response.totalPages = totalPages;
    return response;
  }

  @AuraEnabled(cacheable=false)
  public static AccountLookupValidationResponse validateOrCreateAccountLookups(
    List<String> accountValues,
    Boolean autoCreateMissing
  ) {
    AccountLookupValidationResponse response = new AccountLookupValidationResponse();
    response.matchedKeys = new List<String>();
    response.missingKeys = new List<String>();
    response.createdCount = 0;

    if (accountValues == null || accountValues.isEmpty()) {
      return response;
    }

    Set<String> requestedKeys = new Set<String>();
    Set<String> accountNames = new Set<String>();
    Set<Id> accountIds = new Set<Id>();
    Set<String> idLikeKeys = new Set<String>();
    Map<String, String> normalizedToRawValue = new Map<String, String>();

    for (String inputValue : accountValues) {
      String cleanValue = inputValue == null ? null : inputValue.trim();
      if (String.isBlank(cleanValue)) {
        continue;
      }

      String normalized = cleanValue.toLowerCase();
      requestedKeys.add(normalized);
      normalizedToRawValue.put(normalized, cleanValue);

      if (isLikelySalesforceId(cleanValue)) {
        try {
          accountIds.add((Id) cleanValue);
          idLikeKeys.add(normalized);
        } catch (Exception e) {
          // Ignorar IDs mal formados para no romper validación completa
        }
      } else {
        accountNames.add(cleanValue);
      }
    }

    Set<String> matchedKeysSet = new Set<String>();
    if (!accountNames.isEmpty()) {
      for (Account accByName : [
        SELECT Name
        FROM Account
        WHERE Name IN :accountNames
      ]) {
        matchedKeysSet.add(accByName.Name.toLowerCase());
      }
    }
    if (!accountIds.isEmpty()) {
      for (Account accById : [SELECT Id FROM Account WHERE Id IN :accountIds]) {
        matchedKeysSet.add(String.valueOf(accById.Id).toLowerCase());
      }
    }

    Boolean shouldAutoCreate = autoCreateMissing == true;
    if (shouldAutoCreate) {
      List<Account> toCreate = new List<Account>();
      List<String> toCreateNormalizedKeys = new List<String>();

      for (String requested : requestedKeys) {
        if (
          matchedKeysSet.contains(requested) || idLikeKeys.contains(requested)
        ) {
          continue;
        }

        String accountName = normalizedToRawValue.get(requested);
        if (String.isBlank(accountName)) {
          continue;
        }

        toCreate.add(new Account(Name = accountName));
        toCreateNormalizedKeys.add(requested);
      }

      if (!toCreate.isEmpty()) {
        Database.SaveResult[] creationResults = Database.insert(
          toCreate,
          false
        );
        for (Integer i = 0; i < creationResults.size(); i++) {
          if (creationResults[i].isSuccess()) {
            matchedKeysSet.add(toCreateNormalizedKeys[i]);
            response.createdCount++;
          }
        }
      }
    }

    response.matchedKeys.addAll(matchedKeysSet);
    for (String requested : requestedKeys) {
      if (!matchedKeysSet.contains(requested)) {
        response.missingKeys.add(requested);
      }
    }
    return response;
  }

  private static Boolean isLikelySalesforceId(String value) {
    if (String.isBlank(value)) {
      return false;
    }
    return Pattern.matches('^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$', value);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Leer registros existentes de Custom Metadata Food_Excel_Imports__mdt
  // ─────────────────────────────────────────────────────────────────────────
  @AuraEnabled(cacheable=true)
  public static MetadataTableResponse getCustomMetadataRecords() {
    List<Food_Excel_Imports__mdt> records = [
      SELECT
        Id,
        Label,
        DeveloperName,
        Account__c,
        Main_Dish__c,
        Total_Items__c,
        Total_Cost__c,
        Included_Dessert__c,
        Payment_Method__c,
        Delivered_On_Time__c,
        Driver_Name__c,
        Star_Rating__c,
        Promo_Code__c,
        Food_Order_Name__c
      FROM Food_Excel_Imports__mdt
      ORDER BY Label ASC
    ];

    List<String> columns = new List<String>{
      'Account',
      'Main Dish',
      'Total Items',
      'Total Cost',
      'Included Dessert',
      'Payment Method',
      'Delivered On Time',
      'Driver Name',
      'Star Rating',
      'Promo Code'
    };

    List<Map<String, Object>> rows = new List<Map<String, Object>>();
    for (Food_Excel_Imports__mdt rec : records) {
      Map<String, Object> row = new Map<String, Object>();
      row.put('id', rec.DeveloperName);
      row.put('Account', rec.Account__c);
      row.put('Main Dish', rec.Main_Dish__c);
      row.put('Total Items', rec.Total_Items__c);
      row.put('Total Cost', rec.Total_Cost__c);
      row.put('Included Dessert', rec.Included_Dessert__c);
      row.put('Payment Method', rec.Payment_Method__c);
      row.put('Delivered On Time', rec.Delivered_On_Time__c);
      row.put('Driver Name', rec.Driver_Name__c);
      row.put('Star Rating', rec.Star_Rating__c);
      row.put('Promo Code', rec.Promo_Code__c);
      rows.add(row);
    }

    MetadataTableResponse response = new MetadataTableResponse();
    response.columns = columns;
    response.rows = rows;
    response.totalRecords = rows.size();
    return response;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Upsert registros en Custom Metadata via Metadata.deployContainer (async)
  // Recibe lista de filas parseadas del Excel con las mismas keys que COLUMN_SCHEMA
  // ─────────────────────────────────────────────────────────────────────────
  @AuraEnabled
  public static UpsertMetadataResponse upsertFoodExcelRecords(
    List<Map<String, Object>> importedRows
  ) {
    if (importedRows == null || importedRows.isEmpty()) {
      throw new AuraHandledException('No se recibieron filas para procesar.');
    }

    // Consultar devNames existentes para decidir insert vs update
    Set<String> existingDevNames = new Set<String>();
    for (Food_Excel_Imports__mdt existing : [
      SELECT DeveloperName
      FROM Food_Excel_Imports__mdt
    ]) {
      existingDevNames.add(existing.DeveloperName);
    }

    Metadata.DeployContainer deployContainer = new Metadata.DeployContainer();
    Integer insertedCount = 0;
    Integer updatedCount = 0;

    for (Integer i = 0; i < importedRows.size(); i++) {
      Map<String, Object> rowData = importedRows[i];

      // Generar DeveloperName único basado en Account + índice (sanitizado)
      String accountVal = rowData.containsKey('Account') &&
        rowData.get('Account') != null
        ? String.valueOf(rowData.get('Account')).replaceAll('[^a-zA-Z0-9]', '_')
        : 'Row';
      if (accountVal.length() > 30) {
        accountVal = accountVal.substring(0, 30);
      }
      String devName = accountVal + '_' + String.valueOf(i + 1);

      // Label visible
      String labelVal = (rowData.containsKey('Account') &&
        rowData.get('Account') != null)
        ? String.valueOf(rowData.get('Account'))
        : ('Imported Row ' + (i + 1));
      if (labelVal.length() > 40) {
        labelVal = labelVal.substring(0, 40);
      }

      Metadata.CustomMetadata cmrec = new Metadata.CustomMetadata();
      cmrec.fullName = 'Food_Excel_Imports.' + devName;
      cmrec.label = labelVal;

      // Campos del registro
      cmrec.values = new List<Metadata.CustomMetadataValue>();

      addCmtValue(cmrec, 'Account__c', rowData.get('Account'));
      addCmtValue(cmrec, 'Main_Dish__c', rowData.get('Main Dish'));
      addCmtValue(
        cmrec,
        'Total_Items__c',
        toDecimal(rowData.get('Total Items'))
      );
      addCmtValue(cmrec, 'Total_Cost__c', toDecimal(rowData.get('Total Cost')));
      addCmtValue(
        cmrec,
        'Included_Dessert__c',
        toBoolean(rowData.get('Included Dessert'))
      );
      addCmtValue(cmrec, 'Payment_Method__c', rowData.get('Payment Method'));
      addCmtValue(
        cmrec,
        'Delivered_On_Time__c',
        toBoolean(rowData.get('Delivered On Time'))
      );
      addCmtValue(cmrec, 'Driver_Name__c', rowData.get('Driver Name'));
      addCmtValue(
        cmrec,
        'Star_Rating__c',
        toDecimal(rowData.get('Star Rating'))
      );
      addCmtValue(cmrec, 'Promo_Code__c', rowData.get('Promo Code'));

      deployContainer.addMetadata(cmrec);

      if (existingDevNames.contains(devName)) {
        updatedCount++;
      } else {
        insertedCount++;
      }
    }

    Id deployRequestId = Metadata.Operations.enqueueDeployment(
      deployContainer,
      null
    );

    UpsertMetadataResponse response = new UpsertMetadataResponse();
    response.insertedCount = insertedCount;
    response.updatedCount = updatedCount;
    response.deployRequestId = (String) deployRequestId;
    response.message =
      'Deploy encolado: ' +
      insertedCount +
      ' nuevo(s) / ' +
      updatedCount +
      ' actualizado(s). Deploy ID: ' +
      deployRequestId;
    return response;
  }

  private static void addCmtValue(
    Metadata.CustomMetadata rec,
    String fieldName,
    Object value
  ) {
    Metadata.CustomMetadataValue cmv = new Metadata.CustomMetadataValue();
    cmv.field = fieldName;
    cmv.value = value;
    rec.values.add(cmv);
  }

  private static Decimal toDecimal(Object val) {
    if (val == null || String.valueOf(val).trim() == '') {
      return null;
    }
    try {
      return Decimal.valueOf(
        String.valueOf(val).trim().replaceAll('[^0-9.\\-]', '')
      );
    } catch (Exception e) {
      return null;
    }
  }

  private static Boolean toBoolean(Object val) {
    if (val == null) {
      return false;
    }
    if (val instanceof Boolean) {
      return (Boolean) val;
    }
    String s = String.valueOf(val).trim().toLowerCase();
    return (s == 'true' || s == 'yes' || s == '1' || s == 'si' || s == 'sí');
  }
}

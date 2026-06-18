import { LightningElement, track, wire } from "lwc";
import { loadScript } from "lightning/platformResourceLoader";
import { ShowToastEvent } from "lightning/platformShowToastEvent";
import { refreshApex } from "@salesforce/apex";
import sendSuccessEmail from "@salesforce/apex/ExcelDataImportNotification.sendSuccessEmail";
import initChunkedCsvUpload from "@salesforce/apex/ExcelImportAsyncController.initChunkedCsvUpload";
import uploadCsvChunk from "@salesforce/apex/ExcelImportAsyncController.uploadCsvChunk";
import finalizeChunkedCsvUpload from "@salesforce/apex/ExcelImportAsyncController.finalizeChunkedCsvUpload";
import getImportStatus from "@salesforce/apex/ExcelImportAsyncController.getImportStatus";
import getPreviewData from "@salesforce/apex/ExcelImportAsyncController.getPreviewData";
import getCsvPage from "@salesforce/apex/ExcelImportAsyncController.getCsvPage";
import getCustomMetadataRecords from "@salesforce/apex/ExcelImportAsyncController.getCustomMetadataRecords";
import upsertFoodExcelRecords from "@salesforce/apex/ExcelImportAsyncController.upsertFoodExcelRecords";

import SHEETJS_LIB from "@salesforce/resourceUrl/SheetJS";

const PAGE_SIZE = 50;
const SERVER_PAGE_SIZE = 200;
const MAX_COLUMNS = 10;
const CHUNK_SIZE = 5000; // * Se procesa este número de filas para dejar de congelar la UI
const MAX_FILE_SIZE_MB = 50;
const MAX_CLIENT_ROWS = 10000;
const PREVIEW_MAX_ROWS = 1000;
const AUTO_CONVERT_MAX_MB = 8;
const CSV_CHUNK_SIZE = 120000;

// * Bloque de validaciones que trabajan junto con las Custom Metadata
const COLUMN_SCHEMA = {
  Account: { type: "lookup", required: true, lookupObject: "Account" },
  "Main Dish": { type: "text", required: true },
  "Total Items": { type: "number", required: true, min: 0 },
  "Total Cost": { type: "currency", required: true, min: 0 },
  "Included Dessert": { type: "boolean", required: false },
  "Payment Method": { type: "text", required: false },
  "Delivered On Time": { type: "boolean", required: false },
  "Driver Name": { type: "text", required: false },
  "Star Rating": { type: "number", required: false, min: 0, max: 5 },
  "Promo Code": { type: "text", required: false }
};

export default class ExcelDataImport extends LightningElement {
  acceptedFormats = [".xlsx", ".xls", ".csv"];
  currentJobId;
  currentContentDocumentId;
  serverProgress = 0;
  serverStatus = "Idle";
  serverStatusMessage = "";
  hasLoadedServerPreview = false;
  useServerPagination = false;

  @track tableData = [];
  @track columns = [];
  @track draftValues = [];
  @track tableErrors = {};
  @track importProgress = 0;
  @track importStatusMessage = "";
  @track validationErrors = [];

  @track sortedBy;
  @track sortDirection = "asc";

  @track currentPage = 1;
  @track totalPages = 1;
  @track totalRecords = 0;

  isLoading = false;
  hasData = false;
  sheetJsInitialized = false;
  isScriptLoading = false;
  _cmtWireResult; // * refreshApex

  _allData = []; // Todos los registros parseados (backing store)
  _columnKeys = []; // * Cache de las keys de columnas
  _isLargeFilePreview = false;
  _cmtLoaded = false; // * Ya se cargaron datos CMT al inicio

  // * Wire: al iniciar, cargar los Custom Metadata Types
  @wire(getCustomMetadataRecords)
  wiredCmtRecords(result) {
    this._cmtWireResult = result;
    const { data, error } = result;
    if (data) {
      // ? Solo cargamos CMT si no hay un Excel activo ya mostrado
      if (!this._cmtLoaded || !this.hasData) {
        this._applyMetadataTableResponse(data);
        this._cmtLoaded = true;
      }
    } else if (error) {
      console.error("Error cargando Custom Metadata:", error);
    }
  }

  // * Getters para paginación
  get isPrevDisabled() {
    return this.currentPage <= 1;
  }
  get isNextDisabled() {
    return this.currentPage >= this.totalPages;
  }
  get pageInfo() {
    const modeLabel = this.useServerPagination
      ? " (paginación servidor)"
      : this._isLargeFilePreview
        ? " (vista previa)"
        : "";
    return `Página ${this.currentPage} de ${this.totalPages}  ·  ${this.totalRecords.toLocaleString()} registros${modeLabel}`;
  }

  get hasValidationErrors() {
    return this.validationErrors.length > 0;
  }

  get displayedValidationErrors() {
    return this.validationErrors.slice(0, 200);
  }

  get validationErrorSummary() {
    const count = this.validationErrors.length;
    if (!count) {
      return "";
    }
    if (count <= 200) {
      return `${count} error(es) de validación detectado(s).`;
    }
    return `${count} error(es) detectado(s). Mostrando los primeros 200.`;
  }

  // * Lifecycle
  renderedCallback() {
    if (this.sheetJsInitialized || this.isScriptLoading) {
      return;
    }

    this.isScriptLoading = true;
    loadScript(this, SHEETJS_LIB + "/xlsx.full.min.js")
      .then(() => {
        this.sheetJsInitialized = true;
        console.log("SheetJS cargado exitosamente.");
      })
      .catch(() => {
        this.isScriptLoading = false;
        this.showToast(
          "Error",
          "No se pudo cargar la librería SheetJS.",
          "error"
        );
      });
  }

  // * File Upload Handler (flujo unificado)
  handleUnifiedFileUpload(event) {
    if (!this.sheetJsInitialized) {
      this.showToast(
        "Advertencia",
        "SheetJS aún se está inicializando, intenta nuevamente en un momento.",
        "warning"
      );
      return;
    }

    const file = event.target.files[0];
    if (!file) return;
    this.validationErrors = [];
    const fileName = file.name || "";
    const fileExtension = fileName.includes(".")
      ? fileName.split(".").pop().toLowerCase()
      : "";
    const shouldAutoConvert =
      fileExtension === "csv" || file.size <= AUTO_CONVERT_MAX_MB * 1024 * 1024;

    if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
      this.showToast(
        "Error",
        `El archivo excede el tamaño máximo permitido de ${MAX_FILE_SIZE_MB} MB para vista previa local.`,
        "error"
      );
      return;
    }

    this.isLoading = true;
    this.importProgress = 5;
    this.importStatusMessage = "Leyendo archivo...";

    const reader = new FileReader();
    reader.onprogress = (e) => {
      if (e.lengthComputable) {
        this.importProgress = 5 + Math.round((e.loaded / e.total) * 25);
      }
    };

    reader.onload = (e) => {
      this.importProgress = 35;
      this.importStatusMessage =
        "Construyendo vista previa y convirtiendo a CSV...";
      const arrayBuffer = e.target.result;
      this.buildPreviewAndCsv(arrayBuffer, file.name, shouldAutoConvert)
        .then(({ previewData, csvContent, csvFileName }) =>
          this.handleUnifiedParsedData(previewData, csvContent, csvFileName)
        )
        .catch((error) => {
          this.showToast(
            "Error",
            "Fallo al procesar archivo: " + error.message,
            "error"
          );
          this.isLoading = false;
          this.importProgress = 0;
          this.importStatusMessage = "";
        });
    };

    reader.onerror = () => {
      this.showToast("Error", "Fallo de lectura del archivo.", "error");
      this.isLoading = false;
      this.importProgress = 0;
      this.importStatusMessage = "";
    };

    reader.readAsArrayBuffer(file);
  }

  async startServerImportFromCsv(csvContent, csvFileName) {
    try {
      this.serverStatus = "Queued";
      this.serverProgress = 0;
      this.serverStatusMessage = "Subiendo CSV convertido por chunks...";

      const { uploadSessionId } = await initChunkedCsvUpload();
      const totalChunks = Math.ceil(csvContent.length / CSV_CHUNK_SIZE);

      const uploadChunkRecursive = (chunkIndex) => {
        if (chunkIndex >= totalChunks) {
          return Promise.resolve();
        }

        const start = chunkIndex * CSV_CHUNK_SIZE;
        const end = Math.min(start + CSV_CHUNK_SIZE, csvContent.length);
        const chunkContent = csvContent.substring(start, end);

        return uploadCsvChunk({
          uploadSessionId,
          chunkIndex,
          chunkContent
        }).then(() => {
          if (chunkIndex % 5 === 0 || chunkIndex === totalChunks - 1) {
            const percent = Math.floor(((chunkIndex + 1) / totalChunks) * 100);
            this.serverProgress = percent;
            this.serverStatusMessage = `Subiendo chunks al servidor: ${percent}%`;
          }
          return uploadChunkRecursive(chunkIndex + 1);
        });
      };

      await uploadChunkRecursive(0);

      this.serverStatusMessage = "Ensamblando CSV y encolando importación...";
      const response = await finalizeChunkedCsvUpload({
        uploadSessionId,
        fileName: csvFileName
      });
      this.currentContentDocumentId = response.contentDocumentId;
      this.hasLoadedServerPreview = false;
      this.useServerPagination = false;
      this.currentJobId = response.jobId;
      this.serverStatus = response.status;
      this.serverProgress = response.progress;
      this.serverStatusMessage = response.message;
      this.showToast(
        "Archivo enviado",
        'Conversión y envío completados. Usa "Actualizar estado".',
        "success"
      );
    } catch (error) {
      this.showToast("Error", this.normalizeApexError(error), "error");
    }
  }

  async refreshServerStatus() {
    if (!this.currentJobId) {
      return;
    }
    try {
      const status = await getImportStatus({ jobId: this.currentJobId });
      this.serverStatus = status.status;
      this.serverProgress = status.progress;
      this.serverStatusMessage = status.message;

      if (status.status === "Completed" && !this.hasLoadedServerPreview) {
        await this.enableServerPaginationOrPreview();
      }
    } catch (error) {
      this.showToast("Error", this.normalizeApexError(error), "error");
    }
  }

  async enableServerPaginationOrPreview() {
    try {
      await this.loadServerPage(1);
      this.useServerPagination = true;
      this.hasLoadedServerPreview = true;
      this.showToast(
        "Datos listos",
        "Tabla cargada con paginación server-side.",
        "success"
      );
    } catch {
      this.useServerPagination = false;
      await this.loadServerPreview();
    }
  }

  async loadServerPreview() {
    if (!this.currentContentDocumentId) {
      return;
    }

    try {
      const preview = await getPreviewData({
        contentDocumentId: this.currentContentDocumentId,
        maxRows: 1000
      });
      this.applyServerPreview(preview);
      this.hasLoadedServerPreview = true;
      this.showToast("Vista previa lista", preview.message, "success");
    } catch (error) {
      this.showToast(
        "Proceso completado",
        `${this.serverStatusMessage} No se pudo construir vista previa automática: ${this.normalizeApexError(error)}`,
        "warning"
      );
    }
  }

  async loadServerPage(pageNumber) {
    const page = await getCsvPage({
      contentDocumentId: this.currentContentDocumentId,
      pageNumber,
      pageSize: SERVER_PAGE_SIZE
    });
    this.applyServerPage(page);
  }

  // * Parseo seguro para preview local
  parseExcelSafe(arrayBuffer, maxRows = PREVIEW_MAX_ROWS) {
    return Promise.resolve().then(() => {
      const data = new Uint8Array(arrayBuffer);
      const workbook = window.XLSX.read(data, {
        type: "array",
        sheetRows: Math.min(maxRows + 1, MAX_CLIENT_ROWS + 1)
      });

      this.importProgress = 60;
      this.importStatusMessage = "Extrayendo filas...";

      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      const jsonData = window.XLSX.utils.sheet_to_json(worksheet, {
        defval: ""
      });

      this.importProgress = 75;
      return jsonData;
    });
  }

  // * Manejo de datos parseados
  async handleUnifiedParsedData(previewData, csvContent, csvFileName) {
    const validationErrors = await this.validateImportedData(previewData);
    if (validationErrors.length > 0) {
      this.validationErrors = validationErrors;
      this.tableData = [];
      this._allData = [];
      this.columns = [];
      this.hasData = false;
      this.draftValues = [];
      this.tableErrors = {};
      this.totalRecords = 0;
      this.totalPages = 1;
      this.currentPage = 1;
      this.showToast(
        "Error de validación",
        `Se detectaron ${validationErrors.length} error(es). Revisa la lista con celda y detalle.`,
        "error"
      );
      this.isLoading = false;
      this.importProgress = 0;
      this.importStatusMessage = "";
      return;
    }

    this.importProgress = 80;
    this.importStatusMessage = `Preparando vista previa de ${previewData.length.toLocaleString()} registros...`;

    if (previewData.length > 0) {
      this._isLargeFilePreview = true;
      await this.processDataInChunks(previewData);
      if (csvContent) {
        await this.startServerImportFromCsv(csvContent, csvFileName);
        this.showToast(
          "Vista previa lista",
          "Vista previa local lista y pipeline backend iniciado.",
          "success"
        );
      } else {
        this.showToast(
          "Vista previa lista",
          `Para evitar bloqueo del navegador, la conversión automática se limita a ${AUTO_CONVERT_MAX_MB}MB. Usa CSV para pipeline masivo inmediato.`,
          "warning"
        );
      }
      // ? Guardar/actualizar registros en Custom Metadata
      await this._upsertCmtFromImport(previewData);
    } else {
      this.showToast(
        "Advertencia",
        "El archivo subido no contiene datos.",
        "warning"
      );
    }

    this.isLoading = false;
    this.importProgress = 0;
    this.importStatusMessage = "";
  }

  // * Cargar datos de Custom Metadata en la tabla
  _applyMetadataTableResponse(response) {
    const headers = response?.columns || [];
    const rows = response?.rows || [];
    if (headers.length === 0 || rows.length === 0) {
      return;
    }

    this.columns = headers.map((key) => {
      const schemaRule = COLUMN_SCHEMA[key];
      return {
        label: key,
        fieldName: key,
        type: schemaRule?.type || "text",
        editable: false,
        sortable: true,
        required: Boolean(schemaRule?.required),
        min: schemaRule?.min,
        max: schemaRule?.max
      };
    });

    this._allData = rows.map((row, index) => {
      const normalized = { id: row.id || `cmt-${index}` };
      this.columns.forEach((col) => {
        normalized[col.fieldName] = this.normalizeCellValue(
          row[col.fieldName],
          col
        );
      });
      return normalized;
    });

    this.totalRecords = this._allData.length;
    this.totalPages = Math.max(1, Math.ceil(this.totalRecords / PAGE_SIZE));
    this.currentPage = 1;
    this.hasData = this._allData.length > 0;
    this._isLargeFilePreview = false;
    this.refreshPage();
  }

  // * Upsert CMT tras importación exitosa
  async _upsertCmtFromImport(previewData) {
    try {
      /*
       * *********************************************************************************
       * Convertir filas de previewData al formato esperado por Apex
       * (keys son exactamente los mismos que COLUMN_SCHEMA: 'Account', 'Main Dish', etc.)
       * *********************************************************************************
       */
      // TODO: convertir este mapeo a una utilidad reutilizable si se agregan más esquemas.
      const rowsForApex = previewData.map((row) => {
        const mapped = {};
        Object.keys(COLUMN_SCHEMA).forEach((col) => {
          mapped[col] = row[col] !== undefined ? row[col] : null;
        });
        return mapped;
      });

      const result = await upsertFoodExcelRecords({
        importedRows: rowsForApex
      });
      this.showToast("Custom Metadata actualizado", result.message, "success");
      // ? Refrescar wire para que la tabla muestre los nuevos datos CMT
      if (this._cmtWireResult) {
        await refreshApex(this._cmtWireResult);
      }
    } catch (error) {
      this.showToast(
        "Advertencia CMT",
        "Los datos se muestran localmente pero el guardado en Custom Metadata falló: " +
          this.normalizeApexError(error),
        "warning"
      );
    }
  }

  async validateImportedData(rows) {
    const errors = [];
    if (!Array.isArray(rows) || rows.length === 0) {
      return errors;
    }

    const headers = Object.keys(rows[0] || {});
    const headerIndexMap = new Map(headers.map((name, index) => [name, index]));

    Object.entries(COLUMN_SCHEMA).forEach(([columnName, rule]) => {
      if (rule.required && !headerIndexMap.has(columnName)) {
        errors.push({
          key: `missing-${columnName}`,
          cell: "Encabezado",
          column: columnName,
          message: `Falta la columna requerida "${columnName}".`
        });
      }
    });

    rows.forEach((row, rowIndex) => {
      const excelRow = rowIndex + 2;
      headers.forEach((columnName, columnIndex) => {
        const rule = COLUMN_SCHEMA[columnName];
        if (!rule) {
          return;
        }

        const rawValue = row[columnName];
        const isEmpty =
          rawValue === "" || rawValue === null || rawValue === undefined;
        const cellRef = `${this.toExcelColumnName(columnIndex + 1)}${excelRow}`;

        if (rule.required && isEmpty) {
          errors.push({
            key: `${cellRef}-${columnName}-required`,
            cell: cellRef,
            column: columnName,
            message: `El campo es requerido.`
          });
          return;
        }

        if (isEmpty) {
          return;
        }

        if (rule.type === "number" || rule.type === "currency") {
          const parsed = this.parseNumericValue(
            rawValue,
            rule.type === "currency"
          );
          if (!parsed.isValid) {
            errors.push({
              key: `${cellRef}-${columnName}-numeric`,
              cell: cellRef,
              column: columnName,
              message: `Debe ser un valor ${rule.type === "currency" ? "monetario" : "numérico"} válido.`
            });
            return;
          }
          if (rule.min !== undefined && parsed.value < rule.min) {
            errors.push({
              key: `${cellRef}-${columnName}-min`,
              cell: cellRef,
              column: columnName,
              message: `No puede ser menor a ${rule.min}.`
            });
            return;
          }
          if (rule.max !== undefined && parsed.value > rule.max) {
            errors.push({
              key: `${cellRef}-${columnName}-max`,
              cell: cellRef,
              column: columnName,
              message: `No puede ser mayor a ${rule.max}.`
            });
            return;
          }
        }

        if (rule.type === "boolean") {
          if (!this.isBooleanLike(rawValue)) {
            errors.push({
              key: `${cellRef}-${columnName}-boolean`,
              cell: cellRef,
              column: columnName,
              message: "Debe ser booleano (true/false, yes/no, 1/0, sí/no)."
            });
          }
        }
      });
    });

    return errors;
  }

  parseNumericValue(rawValue, allowCurrencySymbols = false) {
    if (typeof rawValue === "number") {
      return { isValid: Number.isFinite(rawValue), value: rawValue };
    }
    let candidate = String(rawValue).trim();
    if (!candidate) {
      return { isValid: false, value: null };
    }

    if (allowCurrencySymbols) {
      candidate = candidate.replace(/[$€£¥₡]/g, "");
    }
    candidate = candidate.replace(/\s/g, "").replace(/'/g, "");

    const hasComma = candidate.includes(",");
    const hasDot = candidate.includes(".");
    if (hasComma && hasDot) {
      if (candidate.lastIndexOf(",") > candidate.lastIndexOf(".")) {
        candidate = candidate.replace(/\./g, "").replace(",", ".");
      } else {
        candidate = candidate.replace(/,/g, "");
      }
    } else if (hasComma && !hasDot) {
      candidate = candidate.replace(",", ".");
    }

    const parsed = Number(candidate);
    return {
      isValid: !Number.isNaN(parsed) && Number.isFinite(parsed),
      value: parsed
    };
  }

  isBooleanLike(value) {
    if (typeof value === "boolean") {
      return true;
    }
    const normalized = String(value).trim().toLowerCase();
    return ["true", "false", "yes", "no", "1", "0", "si", "sí"].includes(
      normalized
    );
  }

  toExcelColumnName(index) {
    let current = index;
    let label = "";
    while (current > 0) {
      const remainder = (current - 1) % 26;
      label = String.fromCharCode(65 + remainder) + label;
      current = Math.floor((current - 1) / 26);
    }
    return label;
  }

  buildPreviewAndCsv(arrayBuffer, sourceFileName, includeFullCsv) {
    return Promise.resolve().then(() => {
      const data = new Uint8Array(arrayBuffer);
      let csvContent = "";
      if (includeFullCsv) {
        const workbook = window.XLSX.read(data, { type: "array" });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        csvContent = window.XLSX.utils.sheet_to_csv(worksheet);
      }
      const csvFileName = this.buildCsvName(sourceFileName);

      const previewWorkbook = window.XLSX.read(data, {
        type: "array",
        sheetRows: Math.min(PREVIEW_MAX_ROWS + 1, MAX_CLIENT_ROWS + 1)
      });
      const previewSheet =
        previewWorkbook.Sheets[previewWorkbook.SheetNames[0]];
      const previewData = window.XLSX.utils.sheet_to_json(previewSheet, {
        defval: ""
      });

      return { previewData, csvContent, csvFileName };
    });
  }

  async handleParsedData(jsonData) {
    this.importProgress = 80;
    this.importStatusMessage = `Preparando ${jsonData.length.toLocaleString()} registros...`;

    if (jsonData.length > 0) {
      this._isLargeFilePreview = jsonData.length > MAX_CLIENT_ROWS;
      if (this._isLargeFilePreview) {
        this.showToast(
          "Archivo grande detectado",
          `Se cargará una vista previa de ${MAX_CLIENT_ROWS.toLocaleString()} filas. Para procesar ${jsonData.length.toLocaleString()} filas completas usa proceso server-side asíncrono.`,
          "warning"
        );
      }

      // Procesamos en chunks para no bloquear la UI
      const dataForUi = this._isLargeFilePreview
        ? jsonData.slice(0, MAX_CLIENT_ROWS)
        : jsonData;
      await this.processDataInChunks(dataForUi);

      this.importProgress = 95;
      this.importStatusMessage = "Enviando notificación por email...";

      await this.notifySuccessAndEmail();
      this.importProgress = 100;
      this.importStatusMessage = "¡Importación completada!";
    } else {
      this.showToast(
        "Advertencia",
        "El archivo subido no contiene datos.",
        "warning"
      );
    }

    this.isLoading = false;
    this.importProgress = 0;
    this.importStatusMessage = "";
  }

  // ── Helper: ceder control al navegador ───────────────────────────
  yieldToMain() {
    return new Promise((resolve) => {
      // eslint-disable-next-line @lwc/lwc/no-async-operation
      setTimeout(resolve, 0);
    });
  }

  // ── Procesar datos en chunks (no bloquea la UI) ─────────────────
  processDataInChunks(data) {
    // 1) Generar columnas a partir de la primera fila
    const firstRow = data[0];
    const firstRowKeys = Object.keys(firstRow).slice(0, MAX_COLUMNS);
    this._columnKeys = firstRowKeys;

    const dynamicColumns = firstRowKeys.map((key) => {
      const schemaRule = COLUMN_SCHEMA[key];
      const inferredType = this.inferColumnType(data, key);
      const type = schemaRule?.type || inferredType;

      return {
        label: key,
        fieldName: key,
        type: type,
        editable: false, // deshabilitado por defecto para rendimiento
        sortable: true,
        required: Boolean(schemaRule?.required),
        min: schemaRule?.min,
        max: schemaRule?.max
      };
    });

    this.columns = dynamicColumns;

    // 2) Asignar IDs en chunks para no bloquear la UI
    const totalRows = data.length;
    const processedData = new Array(totalRows);

    // Process chunks via a recursive promise chain (avoids await-in-loop)
    const processChunk = (i) => {
      const end = Math.min(i + CHUNK_SIZE, totalRows);

      for (let j = i; j < end; j++) {
        const row = { id: `row-${j}` };
        for (let k = 0; k < firstRowKeys.length; k++) {
          const fieldName = firstRowKeys[k];
          const col = dynamicColumns.find(
            (column) => column.fieldName === fieldName
          );
          row[fieldName] = this.normalizeCellValue(data[j][fieldName], col);
        }
        processedData[j] = row;
      }

      // Actualizar progreso
      this.importProgress =
        80 + Math.round(((i + CHUNK_SIZE) / totalRows) * 10);
      this.importStatusMessage = `Procesando filas ${(i + 1).toLocaleString()} - ${end.toLocaleString()} de ${totalRows.toLocaleString()}...`;

      // Si quedan más chunks, ceder control y procesar el siguiente
      if (end < totalRows) {
        return this.yieldToMain().then(() => processChunk(end));
      }

      // Último chunk: finalizar
      return Promise.resolve();
    };

    return processChunk(0).then(() => {
      this._allData = processedData;
      this.totalRecords = processedData.length;
      this.totalPages = Math.ceil(this.totalRecords / PAGE_SIZE);
      this.currentPage = 1;

      this.refreshPage();

      this.hasData = true;
      this.tableErrors = {};
      this.draftValues = [];
    });
  }

  // ── Refrescar la página actual del datatable ─────────────────────
  refreshPage() {
    const start = (this.currentPage - 1) * PAGE_SIZE;
    const end = start + PAGE_SIZE;
    this.tableData = this._allData.slice(start, end);
  }

  // ── Navegación de páginas ────────────────────────────────────────
  async handlePrevPage() {
    if (this.useServerPagination) {
      if (this.currentPage > 1) {
        await this.loadServerPage(this.currentPage - 1);
      }
      return;
    }
    if (this.currentPage > 1) {
      this.currentPage--;
      this.refreshPage();
      this.draftValues = [];
      this.tableErrors = {};
    }
  }

  async handleNextPage() {
    if (this.useServerPagination) {
      if (this.currentPage < this.totalPages) {
        await this.loadServerPage(this.currentPage + 1);
      }
      return;
    }
    if (this.currentPage < this.totalPages) {
      this.currentPage++;
      this.refreshPage();
      this.draftValues = [];
      this.tableErrors = {};
    }
  }

  async handleFirstPage() {
    if (this.useServerPagination) {
      await this.loadServerPage(1);
      return;
    }
    this.currentPage = 1;
    this.refreshPage();
    this.draftValues = [];
    this.tableErrors = {};
  }

  async handleLastPage() {
    if (this.useServerPagination) {
      await this.loadServerPage(this.totalPages);
      return;
    }
    this.currentPage = this.totalPages;
    this.refreshPage();
    this.draftValues = [];
    this.tableErrors = {};
  }

  // ── Toggle edición (el usuario la activa manualmente) ────────────
  handleToggleEdit() {
    this.columns = this.columns.map((col) => ({
      ...col,
      editable: !col.editable
    }));

    const editing = this.columns[0]?.editable;
    this.showToast(
      editing ? "Edición activada" : "Edición desactivada",
      editing
        ? "Ahora puedes editar las celdas de la tabla."
        : "Las celdas de la tabla son de solo lectura.",
      "info"
    );
  }

  // ── Sorting ──────────────────────────────────────────────────────
  handleSort(event) {
    const { fieldName: sortedBy, sortDirection } = event.detail;

    // Ordenamos TODOS los datos, no solo la página visible
    this._allData.sort((a, b) => {
      let valA = a[sortedBy];
      let valB = b[sortedBy];

      if (valA === undefined || valA === null) valA = "";
      if (valB === undefined || valB === null) valB = "";

      let sortVal = 0;
      if (valA > valB) sortVal = 1;
      if (valA < valB) sortVal = -1;

      return sortDirection === "asc" ? sortVal : sortVal * -1;
    });

    this.sortDirection = sortDirection;
    this.sortedBy = sortedBy;

    // Volvemos a la página 1 tras ordenar
    this.currentPage = 1;
    this.refreshPage();
  }

  handleDraftValuesChange(event) {
    this.draftValues = event.detail.draftValues || [];
  }

  handleCancelEdits() {
    this.draftValues = [];
    this.tableErrors = {};
  }

  // ── Inline Edit / Save ───────────────────────────────────────────
  handleSave(event) {
    const drafts = event.detail.draftValues;
    let errors = { rows: {}, table: {} };
    let isValid = true;

    drafts.forEach((draft) => {
      const rowIndex = this._allData.findIndex((row) => row.id === draft.id);
      if (rowIndex !== -1) {
        const rowErrors = { fieldNames: [], messages: [] };

        for (let key in draft) {
          if (key !== "id") {
            const cellValue = draft[key];
            const columnDef = this.columns.find((col) => col.fieldName === key);

            if (
              columnDef?.required &&
              (cellValue === "" ||
                cellValue === null ||
                cellValue === undefined)
            ) {
              rowErrors.fieldNames.push(key);
              rowErrors.messages.push(`El campo ${key} es requerido.`);
              isValid = false;
              continue;
            }

            if (
              (columnDef?.type === "number" ||
                columnDef?.type === "currency") &&
              cellValue !== "" &&
              Number.isNaN(Number(cellValue))
            ) {
              rowErrors.fieldNames.push(key);
              rowErrors.messages.push(
                `El campo ${key} debe contener un número válido.`
              );
              isValid = false;
              continue;
            }

            if (
              columnDef?.type === "boolean" &&
              cellValue !== "" &&
              typeof cellValue !== "boolean"
            ) {
              rowErrors.fieldNames.push(key);
              rowErrors.messages.push(
                `El campo ${key} debe ser verdadero o falso.`
              );
              isValid = false;
              continue;
            }

            if (
              (columnDef?.type === "number" ||
                columnDef?.type === "currency") &&
              cellValue !== "" &&
              Number(cellValue) < 0
            ) {
              rowErrors.fieldNames.push(key);
              rowErrors.messages.push(
                `El campo ${key} no permite valores negativos.`
              );
              isValid = false;
              continue;
            }

            if (
              (columnDef?.type === "number" ||
                columnDef?.type === "currency") &&
              cellValue !== "" &&
              columnDef?.min !== undefined &&
              Number(cellValue) < columnDef.min
            ) {
              rowErrors.fieldNames.push(key);
              rowErrors.messages.push(
                `El campo ${key} no puede ser menor a ${columnDef.min}.`
              );
              isValid = false;
              continue;
            }

            if (
              (columnDef?.type === "number" ||
                columnDef?.type === "currency") &&
              cellValue !== "" &&
              columnDef?.max !== undefined &&
              Number(cellValue) > columnDef.max
            ) {
              rowErrors.fieldNames.push(key);
              rowErrors.messages.push(
                `El campo ${key} no puede ser mayor a ${columnDef.max}.`
              );
              isValid = false;
            }
          }
        }

        if (rowErrors.fieldNames.length > 0) {
          errors.rows[draft.id] = {
            title: "Error de validación en la fila",
            messages: rowErrors.messages,
            fieldNames: rowErrors.fieldNames
          };
        } else {
          this._allData[rowIndex] = { ...this._allData[rowIndex], ...draft };
        }
      }
    });

    if (isValid) {
      this.refreshPage();
      this.tableErrors = {};
      this.draftValues = [];
      this.showToast("Éxito", "Cambios guardados localmente.", "success");
    } else {
      this.tableErrors = errors;
      this.showToast(
        "Error",
        "Por favor corrige los errores reportados en la tabla.",
        "error"
      );
    }
  }

  // ── Notificación ─────────────────────────────────────────────────
  async notifySuccessAndEmail() {
    this.showToast(
      "Importación Completada",
      "Los datos del archivo fueron cargados en la tabla.",
      "success"
    );

    try {
      await sendSuccessEmail();
      this.showToast(
        "Correo Enviado",
        "Se ha notificado vía email sobre la importación exitosa.",
        "info"
      );
    } catch (error) {
      this.showToast(
        "Error Notificando",
        "Los datos cargaron, pero falló el envío del correo de confirmación.",
        "error"
      );
      console.error("Email callout apex error", error);
    }
  }

  // ── Limpiar ──────────────────────────────────────────────────────
  handleClear() {
    this.tableData = [];
    this._allData = [];
    this._columnKeys = [];
    this.columns = [];
    this.hasData = false;
    this.validationErrors = [];
    this.draftValues = [];
    this.tableErrors = {};
    this.sortDirection = "asc";
    this.sortedBy = null;
    this.currentPage = 1;
    this.totalPages = 1;
    this.totalRecords = 0;
    this._isLargeFilePreview = false;
    this.useServerPagination = false;
    this.currentContentDocumentId = null;
    this.hasLoadedServerPreview = false;
  }

  inferColumnType(data, fieldName) {
    const sampleSize = Math.min(100, data.length);
    let numericMatches = 0;
    let booleanMatches = 0;
    let evaluated = 0;

    for (let i = 0; i < sampleSize; i++) {
      const value = data[i][fieldName];
      if (value === "" || value === null || value === undefined) {
        continue;
      }
      evaluated++;
      if (
        typeof value === "number" ||
        (!Number.isNaN(Number(value)) && value !== "")
      ) {
        numericMatches++;
      }
      if (
        typeof value === "boolean" ||
        ["true", "false", "yes", "no", "1", "0"].includes(
          String(value).trim().toLowerCase()
        )
      ) {
        booleanMatches++;
      }
    }

    if (evaluated === 0) {
      return "text";
    }
    if (booleanMatches === evaluated) {
      return "boolean";
    }
    if (numericMatches === evaluated) {
      return "number";
    }
    return "text";
  }

  normalizeCellValue(rawValue, columnDef) {
    if (!columnDef) {
      return rawValue;
    }
    if (rawValue === null || rawValue === undefined) {
      return "";
    }

    if (columnDef.type === "number" || columnDef.type === "currency") {
      if (rawValue === "") {
        return "";
      }
      const normalized = Number(rawValue);
      return Number.isNaN(normalized) ? rawValue : normalized;
    }

    if (columnDef.type === "boolean") {
      if (typeof rawValue === "boolean") {
        return rawValue;
      }
      const lowered = String(rawValue).trim().toLowerCase();
      if (["true", "yes", "1", "si", "sí"].includes(lowered)) {
        return true;
      }
      if (["false", "no", "0"].includes(lowered)) {
        return false;
      }
      return rawValue;
    }

    return rawValue;
  }

  applyServerPreview(preview) {
    const headers = preview?.columns || [];
    const rows = preview?.rows || [];
    if (headers.length === 0 || rows.length === 0) {
      return;
    }

    this.columns = headers.slice(0, MAX_COLUMNS).map((key) => {
      const schemaRule = COLUMN_SCHEMA[key];
      const inferredType = this.inferColumnType(rows, key);
      return {
        label: key,
        fieldName: key,
        type: schemaRule?.type || inferredType,
        editable: true,
        sortable: true,
        required: Boolean(schemaRule?.required),
        min: schemaRule?.min,
        max: schemaRule?.max
      };
    });

    this._allData = rows.map((row, index) => {
      const normalized = { id: row.id || `srv-${index}` };
      this.columns.forEach((col) => {
        normalized[col.fieldName] = this.normalizeCellValue(
          row[col.fieldName],
          col
        );
      });
      return normalized;
    });

    this.totalRecords = this._allData.length;
    this.totalPages = Math.max(1, Math.ceil(this.totalRecords / PAGE_SIZE));
    this.currentPage = 1;
    this.hasData = true;
    this._isLargeFilePreview = true;
    this.refreshPage();
  }

  applyServerPage(page) {
    const headers = page?.columns || [];
    const rows = page?.rows || [];
    if (headers.length === 0) {
      return;
    }

    this.columns = headers.slice(0, MAX_COLUMNS).map((key) => {
      const schemaRule = COLUMN_SCHEMA[key];
      return {
        label: key,
        fieldName: key,
        type: schemaRule?.type || "text",
        editable: true,
        sortable: false,
        required: Boolean(schemaRule?.required),
        min: schemaRule?.min,
        max: schemaRule?.max
      };
    });

    this.tableData = rows.map((row, index) => {
      const normalized = { id: row.id || `srv-page-${index}` };
      this.columns.forEach((col) => {
        normalized[col.fieldName] = this.normalizeCellValue(
          row[col.fieldName],
          col
        );
      });
      return normalized;
    });

    this.totalRecords = page.totalRecords || this.tableData.length;
    this.currentPage = page.pageNumber || 1;
    this.totalPages = page.totalPages || 1;
    this.hasData = true;
    this._isLargeFilePreview = false;
    this.draftValues = [];
    this.tableErrors = {};
  }

  buildCsvName(sourceFileName) {
    if (!sourceFileName) {
      return "converted-preview.csv";
    }
    const dot = sourceFileName.lastIndexOf(".");
    const baseName =
      dot > 0 ? sourceFileName.substring(0, dot) : sourceFileName;
    return `${baseName}-converted.csv`;
  }

  // * Toast helper
//   todo: Verificar la funcionalidad
  showToast(title, message, variant) {
    this.dispatchEvent(new ShowToastEvent({ title, message, variant }));
  }

  normalizeApexError(error) {
    if (error?.body?.message) {
      return error.body.message;
    }
    if (error?.message) {
      return error.message;
    }
    return "Error inesperado durante la operación.";
  }
}

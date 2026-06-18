import { LightningElement, api } from "lwc";

const DEFAULT_COLUMN_WIDTH = 180;
const MIN_COLUMN_WIDTH = 120;

export default class AdvancedDatatable extends LightningElement {
  // * Identificador de fila y metadatos de tabla recibidos desde el padre.
  @api keyField = "id";
  @api columns = [];
  @api data = [];
  @api draftValues = [];
  @api errors = {};
  @api sortedBy;
  @api sortDirection = "asc";

  colWidths = {};
  editingCell;
  localCellErrors = {};

  resizeState;

  // * Calcula columnas visibles con ancho, estado de orden y marca de requerido.
  get computedColumns() {
    return (this.columns || []).map((col) => {
      const width = this.colWidths[col.fieldName] || DEFAULT_COLUMN_WIDTH;
      return {
        ...col,
        required: Boolean(col.required),
        isSorted: this.sortedBy === col.fieldName,
        sortIcon:
          this.sortDirection === "asc"
            ? "utility:arrowup"
            : "utility:arrowdown",
        widthStyle: `width:${width}px;min-width:${MIN_COLUMN_WIDTH}px;`
      };
    });
  }

  // * Convierte filas crudas en una estructura lista para renderizar celdas editables.
  get displayRows() {
    const allRows = this.data || [];
    return allRows.map((row) => {
      const rowId = row[this.keyField];
      const cells = this.computedColumns.map((col) => {
        const key = `${rowId}-${col.fieldName}`;
        const value = this.getCellValue(
          rowId,
          col.fieldName,
          row[col.fieldName]
        );
        const validationMessage =
          this.getCellError(rowId, col.fieldName) ||
          this.validateCell(value, col);
        const isDirty = this.isCellDirty(rowId, col.fieldName);

        return {
          key,
          fieldName: col.fieldName,
          isEditing:
            this.editingCell &&
            this.editingCell.rowId === rowId &&
            this.editingCell.fieldName === col.fieldName,
          displayValue: this.formatValue(value, col),
          editValue: value,
          editBooleanValue: Boolean(value),
          inputType: this.resolveInputType(col.type),
          isBoolean: col.type === "boolean",
          step: col.type === "currency" ? "0.01" : "any",
          required: Boolean(col.required),
          errorMessage: validationMessage,
          cellClass: `table-cell ${isDirty ? "is-dirty" : ""} ${validationMessage ? "has-error" : ""}`
        };
      });
      return { id: rowId, cells };
    });
  }

  // ! El botón de guardar no debe habilitarse si no hay cambios pendientes.
  get isActionDisabled() {
    return !this.draftValues || this.draftValues.length === 0;
  }

  // * Solicita al padre el cambio de orden para la columna clicada.
  handleSortClick(event) {
    const fieldName = event.currentTarget.dataset.field;
    const nextDirection =
      this.sortedBy === fieldName && this.sortDirection === "asc"
        ? "desc"
        : "asc";
    this.dispatchEvent(
      new CustomEvent("sort", {
        detail: {
          fieldName,
          sortDirection: nextDirection
        }
      })
    );
  }

  // * Inicia el arrastre de ancho de columna.
  handleResizeStart(event) {
    const fieldName = event.currentTarget.dataset.field;
    const startX = event.clientX;
    const baseWidth = this.colWidths[fieldName] || DEFAULT_COLUMN_WIDTH;

    this.resizeState = { fieldName, startX, baseWidth };
    window.addEventListener("mousemove", this.handleResizeMove);
    window.addEventListener("mouseup", this.handleResizeEnd);
  }

  // ? Mantener el ancho mínimo evita columnas ilegibles.
  handleResizeMove = (event) => {
    if (!this.resizeState) {
      return;
    }
    const delta = event.clientX - this.resizeState.startX;
    const nextWidth = Math.max(
      MIN_COLUMN_WIDTH,
      this.resizeState.baseWidth + delta
    );
    this.colWidths = {
      ...this.colWidths,
      [this.resizeState.fieldName]: nextWidth
    };
  };

  // * Limpia listeners y estado temporal al soltar el mouse.
  handleResizeEnd = () => {
    this.resizeState = null;
    window.removeEventListener("mousemove", this.handleResizeMove);
    window.removeEventListener("mouseup", this.handleResizeEnd);
  };

  // * Activa el modo edición solo si la columna lo permite.
  handleCellClick(event) {
    const rowId = event.currentTarget.dataset.rowId;
    const fieldName = event.currentTarget.dataset.field;
    const selectedColumn = (this.columns || []).find(
      (col) => col.fieldName === fieldName
    );
    if (selectedColumn && selectedColumn.editable) {
      this.editingCell = { rowId, fieldName };
    }
  }

  // * Normaliza el valor ingresado y recalcula validación local.
  handleEditorChange(event) {
    const rowId = event.target.dataset.rowId;
    const fieldName = event.target.dataset.field;
    const selectedColumn =
      (this.columns || []).find((col) => col.fieldName === fieldName) || {};
    const isCheckbox = selectedColumn.type === "boolean";
    const rawValue = isCheckbox ? event.target.checked : event.target.value;
    const castedValue = this.castValueByType(rawValue, selectedColumn.type);
    const validationMessage = this.validateCell(castedValue, selectedColumn);

    this.localCellErrors = {
      ...this.localCellErrors,
      [`${rowId}-${fieldName}`]: validationMessage
    };

    const nextDrafts = [...(this.draftValues || [])];
    const draftIndex = nextDrafts.findIndex((d) => d.id === rowId);
    if (draftIndex === -1) {
      nextDrafts.push({ id: rowId, [fieldName]: castedValue });
    } else {
      nextDrafts[draftIndex] = {
        ...nextDrafts[draftIndex],
        [fieldName]: castedValue
      };
    }

    this.dispatchEvent(
      new CustomEvent("draftvalueschange", {
        detail: { draftValues: nextDrafts }
      })
    );
  }

  // * Sale del editor cuando pierde foco.
  handleEditorBlur() {
    this.editingCell = null;
  }

  // * Enter confirma la edición visual.
  handleEditorKeydown(event) {
    if (event.key === "Enter") {
      this.editingCell = null;
    }
  }

  // * Notifica al padre que debe persistir los drafts.
  handleSave() {
    this.dispatchEvent(
      new CustomEvent("save", {
        detail: { draftValues: this.draftValues || [] }
      })
    );
  }

  // ! Cancelar debe limpiar validaciones locales y cerrar el editor.
  handleCancel() {
    this.localCellErrors = {};
    this.editingCell = null;
    this.dispatchEvent(new CustomEvent("cancel"));
  }

  // * Prioriza el valor en draft por encima del valor original.
  getCellValue(rowId, fieldName, originalValue) {
    const draftRow = (this.draftValues || []).find(
      (draft) => draft.id === rowId
    );
    if (draftRow && Object.prototype.hasOwnProperty.call(draftRow, fieldName)) {
      return draftRow[fieldName];
    }
    return originalValue;
  }

  // ? La validación local tiene prioridad, luego cae a errores del servidor/padre.
  getCellError(rowId, fieldName) {
    const key = `${rowId}-${fieldName}`;
    if (this.localCellErrors[key]) {
      return this.localCellErrors[key];
    }
    const rowError = this.errors?.rows?.[rowId];
    if (
      rowError &&
      Array.isArray(rowError.fieldNames) &&
      rowError.fieldNames.includes(fieldName)
    ) {
      return (rowError.messages && rowError.messages[0]) || "Valor inválido.";
    }
    return "";
  }

  // * Una celda se considera dirty si ya tiene un draft para ese campo.
  isCellDirty(rowId, fieldName) {
    const draftRow = (this.draftValues || []).find(
      (draft) => draft.id === rowId
    );
    return Boolean(
      draftRow && Object.prototype.hasOwnProperty.call(draftRow, fieldName)
    );
  }

  // * Mapea tipos lógicos a tipos nativos del input Lightning.
  resolveInputType(type) {
    if (type === "number" || type === "currency") {
      return "number";
    }
    if (type === "boolean") {
      return "checkbox";
    }
    return "text";
  }

  // * Convierte el valor para que coincida con el tipo esperado por la columna.
  castValueByType(value, type) {
    if (type === "number" || type === "currency") {
      if (value === "" || value === null || value === undefined) {
        return "";
      }
      return Number(value);
    }
    if (type === "boolean") {
      return Boolean(value);
    }
    return value;
  }

  // * Valida requerimiento, numéricos y booleanos en el cliente.
  validateCell(value, column) {
    if (
      column.required &&
      (value === "" || value === null || value === undefined)
    ) {
      return "Este campo es requerido.";
    }

    if (
      (column.type === "number" || column.type === "currency") &&
      value !== ""
    ) {
      if (Number.isNaN(Number(value))) {
        return "Debe ser un valor numérico válido.";
      }
    }

    if (
      column.type === "boolean" &&
      value !== "" &&
      typeof value !== "boolean"
    ) {
      return "Debe ser verdadero o falso.";
    }

    return "";
  }

  // * Formatea valores para visualización sin alterar el dato editable.
  formatValue(value, column) {
    const type = column?.type;
    if (type === "boolean") {
      return value ? "True" : "False";
    }
    if (value === null || value === undefined || value === "") {
      return "";
    }
    if (type === "currency") {
      const numericValue = Number(value);
      if (Number.isNaN(numericValue)) {
        return value;
      }
      const currencyCode = column?.currencyCode || "USD";
      const formatted = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: currencyCode,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      }).format(numericValue);
      return `${formatted} ${currencyCode}`;
    }
    return value;
  }
}

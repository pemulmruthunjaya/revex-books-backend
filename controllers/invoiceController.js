const db = require("../db/connection");
const { sendUnexpectedError } = require("../utils/errorResponse");
const crypto = require("node:crypto");
const { ensureReceiptEntrySchema, normalizePaymentMethod, postReceipt } = require("../services/receiptEntryService");
const { postSalesInvoiceJournal } = require("../services/salesInvoiceAccountingService");
const { requireFinancialYearForPosting, requireFinancialYearForMutation, rejectClientFinancialYear } = require("../services/financialYearService");

let invoiceStatusColumnReady = false;
let invoiceMrpColumnsReady = false;
let invoiceDiscountColumnsReady = false;

const ensureInvoiceStatusColumn = async () => {
  if (invoiceStatusColumnReady) {
    return;
  }

  await db.query(
    "ALTER TABLE invoices MODIFY status VARCHAR(30) NOT NULL DEFAULT 'pending'"
  );

  invoiceStatusColumnReady = true;
};

const ensureInvoiceMrpColumns = async () => {
  if (invoiceMrpColumnsReady) {
    return;
  }

  const [productColumns] = await db.query("SHOW COLUMNS FROM products LIKE 'mrp'");
  if (!productColumns.length) {
    await db.query(
      "ALTER TABLE products ADD COLUMN mrp DECIMAL(10,2) NOT NULL DEFAULT 0"
    );
  }

  const [invoiceItemColumns] = await db.query("SHOW COLUMNS FROM invoice_items LIKE 'mrp'");
  if (!invoiceItemColumns.length) {
    await db.query(
      "ALTER TABLE invoice_items ADD COLUMN mrp DECIMAL(10,2) NOT NULL DEFAULT 0"
    );
  }

  invoiceMrpColumnsReady = true;
};

const ensureInvoiceDiscountColumns = async () => {
  if (invoiceDiscountColumnsReady) return;

  const [invoiceColumns] = await db.query("SHOW COLUMNS FROM invoices");
  const invoiceColumnNames = new Set(invoiceColumns.map((column) => column.Field));
  if (!invoiceColumnNames.has("discount_amount")) {
    await db.query(
      "ALTER TABLE invoices ADD COLUMN discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER subtotal"
    );
  }

  const [itemColumns] = await db.query("SHOW COLUMNS FROM invoice_items");
  const itemColumnNames = new Set(itemColumns.map((column) => column.Field));
  if (!itemColumnNames.has("discount_type")) {
    await db.query(
      "ALTER TABLE invoice_items ADD COLUMN discount_type VARCHAR(10) NOT NULL DEFAULT 'AMOUNT' AFTER mrp"
    );
  }
  if (!itemColumnNames.has("discount_value")) {
    await db.query(
      "ALTER TABLE invoice_items ADD COLUMN discount_value DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER discount_type"
    );
  }
  if (!itemColumnNames.has("discount_amount")) {
    await db.query(
      "ALTER TABLE invoice_items ADD COLUMN discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER discount_value"
    );
  }

  invoiceDiscountColumnsReady = true;
};

const calculateItemDiscount = (item, grossAmount) => {
  const discountType =
    String(item.discount_type || "AMOUNT").toUpperCase() === "PERCENT"
      ? "PERCENT"
      : "AMOUNT";
  const rawValue = Math.max(0, Number(item.discount_value ?? item.discount ?? 0));
  const discountValue =
    discountType === "PERCENT" ? Math.min(rawValue, 100) : rawValue;
  const discountAmount =
    discountType === "PERCENT"
      ? (grossAmount * discountValue) / 100
      : Math.min(discountValue, grossAmount);

  return { discountType, discountValue, discountAmount };
};

const normalizeBillDiscount = (type, value, available, label) => {
  const normalizedType = String(type || "amount").toLowerCase();
  if (!["percent", "amount"].includes(normalizedType)) {
    throw invoiceCreationError(`${label} discount type must be percent or amount`);
  }
  const normalizedValue = Number(value || 0);
  if (!Number.isFinite(normalizedValue) || normalizedValue < 0 || (normalizedType === "percent" && normalizedValue > 100)) {
    throw invoiceCreationError(`${label} discount value is invalid`);
  }
  const amount = normalizedType === "percent"
    ? (available * normalizedValue) / 100
    : Math.min(normalizedValue, available);
  return { type: normalizedType, value: normalizedValue, amount };
};

const parseSerialNumbers = (value, quantity) => {
  let serials = value ?? [];
  if (typeof serials === "string") {
    try { serials = JSON.parse(serials); } catch { serials = serials.split(/[\n,]+/); }
  }
  if (!Array.isArray(serials)) throw invoiceCreationError("Serial/IMEI values must be an array");
  serials = serials.map((serial) => String(serial).trim()).filter(Boolean);
  if (serials.some((serial) => serial.length > 100)) throw invoiceCreationError("Serial/IMEI values must not exceed 100 characters");
  if (serials.length > Number(quantity)) throw invoiceCreationError("Serial/IMEI count cannot exceed item quantity");
  return serials;
};

const normalizeDate = (value, label) => {
  if (!value) return null;
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw invoiceCreationError(`${label} is invalid`);
  }
  return text;
};

const normalizeAdvancedItem = (item, quantity) => {
  const unit = String(item.unit || "").trim() || null;
  const batchNo = String(item.batch_no || "").trim() || null;
  if (unit && unit.length > 30) throw invoiceCreationError("Unit must not exceed 30 characters");
  if (batchNo && batchNo.length > 100) throw invoiceCreationError("Batch number must not exceed 100 characters");
  const manufacturedDate = normalizeDate(item.manufactured_date, "Manufacturing date");
  const expiryDate = normalizeDate(item.expiry_date, "Expiry date");
  if (manufacturedDate && expiryDate && expiryDate < manufacturedDate) {
    throw invoiceCreationError("Expiry date cannot precede manufacturing date");
  }
  return {
    description: String(item.description || "").slice(0, 2000) || null,
    unit,
    serials: parseSerialNumbers(item.serial_numbers ?? item.serial_numbers_json, quantity),
    batchNo,
    manufacturedDate,
    expiryDate,
  };
};

const calculateInvoiceLevelTotals = ({ subtotal, itemDiscount, tax, body }) => {
  const afterItemsAndTax = subtotal - itemDiscount + tax;
  const overall = normalizeBillDiscount(body.overall_discount_type, body.overall_discount_value, afterItemsAndTax, "Overall");
  const afterOverall = Math.max(0, afterItemsAndTax - overall.amount);
  const additional = normalizeBillDiscount(body.additional_discount_type, body.additional_discount_value, afterOverall, "Additional");
  const beforeRoundOff = Math.max(0, afterOverall - additional.amount);
  const roundOff = Number(body.round_off_amount || 0);
  if (!Number.isFinite(roundOff) || Math.abs(roundOff) > 1) throw invoiceCreationError("Round-off amount must be between -1 and 1");
  return { overall, additional, roundOff, total: Math.max(0, beforeRoundOff + roundOff) };
};

/**
 * 🔢 AUTO INVOICE NUMBER GENERATOR
 */
const getNextInvoiceNumberFromExisting = async (company_id, prefix, executor = db) => {
  const likePattern = `${prefix}-%`;
  const [rows] = await executor.query(
    `SELECT MAX(CAST(SUBSTRING_INDEX(invoice_number, '-', -1) AS UNSIGNED)) AS max_number
     FROM invoices
     WHERE company_id = ? AND invoice_number LIKE ?`,
    [company_id, likePattern]
  );

  return Number(rows[0]?.max_number || 0) + 1;
};

const generateInvoiceNumber = async (company_id, executor = db) => {
  const [settings] = await executor.query(
    "SELECT * FROM invoice_settings WHERE company_id=? LIMIT 1 FOR UPDATE",
    [company_id]
  );

  if (!settings.length) {
    const prefix = "INV";
    const nextNumber = await getNextInvoiceNumberFromExisting(company_id, prefix, executor);

    await executor.query(
      `INSERT INTO invoice_settings (company_id, prefix, current_number)
       VALUES (?, ?, ?)`,
      [company_id, prefix, nextNumber]
    );

    return generateInvoiceNumber(company_id, executor);
  }

  const { prefix, current_number } = settings[0];
  const nextNumberFromExisting =
    await getNextInvoiceNumberFromExisting(company_id, prefix, executor);
  const invoiceNumberValue = Math.max(
    Number(current_number || 1),
    nextNumberFromExisting
  );

  const invoiceNumber =
    `${prefix}-${String(invoiceNumberValue).padStart(4, "0")}`;

  await executor.query(
    "UPDATE invoice_settings SET current_number = ? WHERE company_id=?",
    [invoiceNumberValue + 1, company_id]
  );

  return invoiceNumber;
};

const previewNextInvoiceNumber = async (companyId, executor = db) => {
  const [settings] = await executor.query(
    "SELECT prefix, current_number FROM invoice_settings WHERE company_id=? LIMIT 1",
    [companyId]
  );
  const prefix = settings[0]?.prefix || "INV";
  const currentNumber = Number(settings[0]?.current_number || 1);
  const nextNumberFromExisting = await getNextInvoiceNumberFromExisting(
    companyId,
    prefix,
    executor
  );
  const number = Math.max(currentNumber, nextNumberFromExisting);
  return `${prefix}-${String(number).padStart(4, "0")}`;
};

/**
 * ===============================
 * ✅ CREATE INVOICE + STOCK FIX
 * ===============================
 */
const invoiceCreationError = (message, status = 400, code) => {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
};

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const nullableText = (value, maxLength) => {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (maxLength && text.length > maxLength) {
    throw invoiceCreationError(`Value must not exceed ${maxLength} characters`);
  }
  return text;
};

const normalizeRequestId = (value) => nullableText(value, 80);
const settlementIdempotencyKey = (requestId, companyId, invoiceId) => requestId
  ? `invoice:${crypto.createHash("sha256").update(requestId).digest("hex")}`
  : `invoice-${companyId}-${invoiceId}-settlement`;

const normalizeSettlement = (value, totalAmount) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invoiceCreationError("settlement must be an object", 400, "INVALID_SETTLEMENT");
  }
  const amount = Number(value.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > Number(totalAmount)) {
    throw invoiceCreationError(
      "settlement amount must be greater than zero and cannot exceed invoice total",
      400,
      "INVALID_SETTLEMENT_AMOUNT"
    );
  }
  const accountId = Number(value.account_id);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    throw invoiceCreationError("settlement account_id is required", 400, "INVALID_SETTLEMENT_ACCOUNT");
  }
  return {
    amount,
    paymentMethod: normalizePaymentMethod(value.payment_method),
    accountId,
    referenceNumber: nullableText(value.reference_number, 120),
  };
};

const normalizeInvoiceType = (value, { required = false } = {}) => {
  if (value === null || value === undefined || String(value).trim() === "") {
    if (required) throw invoiceCreationError("invoice_type must be CASH or CREDIT", 400, "INVALID_INVOICE_TYPE");
    return null;
  }
  const type = String(value).trim().toUpperCase();
  if (!["CASH", "CREDIT"].includes(type)) {
    throw invoiceCreationError("invoice_type must be CASH or CREDIT", 400, "INVALID_INVOICE_TYPE");
  }
  return type;
};

const normalizeCreditDays = (value) => {
  const days = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    throw invoiceCreationError("credit_days must be an integer between 0 and 3650", 400, "INVALID_CREDIT_DAYS");
  }
  return days;
};

const normalizeInvoiceDate = (value) => {
  const text = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw invoiceCreationError("invoice_date is invalid");
  }
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw invoiceCreationError("invoice_date is invalid");
  }
  return text;
};

const addCalendarDays = (dateText, days) => {
  const normalized = normalizeInvoiceDate(dateText);
  const [year, month, day] = normalized.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
};

const dateValueToText = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return normalizeInvoiceDate(String(value).slice(0, 10));
};

const resolveInvoicePersistence = async ({ body, companyId, connection, existing = null, creating = false }) => {
  const explicitType = hasOwn(body, "invoice_type");
  const currentType = normalizeInvoiceType(existing?.invoice_type);
  const invoiceType = creating
    ? normalizeInvoiceType(body.invoice_type, { required: true })
    : explicitType
      ? normalizeInvoiceType(body.invoice_type)
      : currentType;

  if (!creating && currentType && !invoiceType) {
    throw invoiceCreationError(
      "A classified invoice cannot be changed back to Legacy/Unspecified",
      409,
      "INVOICE_TYPE_CHANGE_NOT_ALLOWED"
    );
  }
  if (!creating && currentType === "CREDIT" && invoiceType === "CASH") {
    throw invoiceCreationError(
      "Credit invoices cannot be converted to Cash without an accounting conversion workflow",
      409,
      "INVOICE_TYPE_CHANGE_NOT_ALLOWED"
    );
  }

  const invoiceDate = normalizeInvoiceDate(body.invoice_date);
  if (!invoiceType) {
    const customerName = nullableText(
      hasOwn(body, "customer_name") ? body.customer_name : existing?.customer_name,
      255
    );
    if (!customerName) throw invoiceCreationError("Customer name is required for a legacy invoice");
    return {
      invoiceType: null,
      customerId: hasOwn(body, "customer_id") ? (body.customer_id || null) : (existing?.customer_id || null),
      customerName,
      customerPhone: hasOwn(body, "customer_phone") ? nullableText(body.customer_phone, 20) : (existing?.customer_phone || null),
      cashCustomerName: existing?.cash_customer_name || null,
      cashCustomerMobile: existing?.cash_customer_mobile || null,
      creditDays: existing?.credit_days ?? null,
      dueDate: dateValueToText(existing?.due_date),
      shippingAddress: hasOwn(body, "shipping_address") ? nullableText(body.shipping_address) : (existing?.shipping_address || null),
    };
  }

  if (invoiceType === "CASH") {
    if (body.customer_id !== null && body.customer_id !== undefined && String(body.customer_id).trim() !== "") {
      throw invoiceCreationError("customer_id must be null for a Cash invoice", 400, "CASH_CUSTOMER_ID_NOT_ALLOWED");
    }
    if ((body.credit_days !== null && body.credit_days !== undefined && String(body.credit_days).trim() !== "") ||
        (body.due_date !== null && body.due_date !== undefined && String(body.due_date).trim() !== "")) {
      throw invoiceCreationError(
        "credit_days and due_date must be null for a Cash invoice",
        400,
        "CASH_CREDIT_TERMS_NOT_ALLOWED"
      );
    }
    const cashCustomerName = nullableText(
      hasOwn(body, "cash_customer_name")
        ? body.cash_customer_name
        : existing?.cash_customer_name || (!currentType ? existing?.customer_name : null),
      255
    );
    const cashCustomerMobile = nullableText(
      hasOwn(body, "cash_customer_mobile")
        ? body.cash_customer_mobile
        : existing?.cash_customer_mobile || (!currentType ? existing?.customer_phone : null),
      50
    );
    return {
      invoiceType,
      customerId: null,
      customerName: cashCustomerName || "Cash Customer",
      customerPhone: cashCustomerMobile ? cashCustomerMobile.slice(0, 20) : null,
      cashCustomerName,
      cashCustomerMobile,
      creditDays: null,
      dueDate: null,
      shippingAddress: hasOwn(body, "shipping_address") ? nullableText(body.shipping_address) : (existing?.shipping_address || null),
    };
  }

  const customerIdValue = hasOwn(body, "customer_id") ? body.customer_id : existing?.customer_id;
  const customerId = Number(customerIdValue);
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    throw invoiceCreationError("customer_id is required for a Credit invoice", 400, "CREDIT_CUSTOMER_REQUIRED");
  }
  const [customers] = await connection.query(
    `SELECT id, name, phone, credit_period_days, shipping_address, billing_address
     FROM customers WHERE id=? AND company_id=? LIMIT 1`,
    [customerId, companyId]
  );
  if (!customers.length) {
    throw invoiceCreationError("Customer not found for this company", 404, "CREDIT_CUSTOMER_NOT_FOUND");
  }
  const customer = customers[0];
  const sameCreditCustomer = currentType === "CREDIT" && Number(existing?.customer_id) === customerId;
  const creditDays = hasOwn(body, "credit_days")
    ? normalizeCreditDays(body.credit_days)
    : sameCreditCustomer && existing?.credit_days !== null && existing?.credit_days !== undefined
      ? normalizeCreditDays(existing.credit_days)
      : normalizeCreditDays(customer.credit_period_days ?? 30);
  const shippingAddress = hasOwn(body, "shipping_address")
    ? nullableText(body.shipping_address)
    : sameCreditCustomer
      ? (existing?.shipping_address || null)
      : nullableText(customer.shipping_address || customer.billing_address);

  return {
    invoiceType,
    customerId,
    customerName: sameCreditCustomer ? existing.customer_name : String(customer.name).trim(),
    customerPhone: sameCreditCustomer ? (existing.customer_phone || null) : nullableText(customer.phone, 20),
    cashCustomerName: null,
    cashCustomerMobile: null,
    creditDays,
    dueDate: addCalendarDays(invoiceDate, creditDays),
    shippingAddress,
  };
};

const ensureInvoiceCreationSchema = async () => {
  await ensureInvoiceMrpColumns();
  await ensureInvoiceDiscountColumns();
};

const createInvoiceRecord = async ({ body, user, connection = db }) => {
    rejectClientFinancialYear(body);

    const { invoice_date, items } = body;
    const company_id = user.company_id;
    const created_by = user.user_id;
    const requestId = normalizeRequestId(body.request_id);

    if (!invoice_date || !items?.length) {
      throw invoiceCreationError("Missing required fields");
    }
    // Match close/valuation lock ordering: tenant before affected FY rows.
    await require("../services/inventoryGlService").transaction(connection, company_id);
    const financialYear = await requireFinancialYearForPosting(company_id, invoice_date, connection);

    if (requestId) {
      const [existing] = await connection.query(
        `SELECT id invoice_id,invoice_number,payment_status
         FROM invoices WHERE company_id=? AND request_id=? LIMIT 1 FOR UPDATE`,
        [company_id, requestId]
      );
      if (existing.length) {
        return { message: "Invoice request already processed", ...existing[0], duplicate: true };
      }
    }

    await require("../services/accountsReceivableResolver").resolveAccountsReceivable(connection, company_id, financialYear.id);
    // Embedded receipt readiness must be held on the invoice transaction before
    // invoice numbering, stock, invoice or accounting writes can begin.
    if (body.settlement != null) await require("../services/paymentTransactionReadiness").assertPaymentTransaction(connection, "receipt");
    const inventoryGl = require("../services/inventoryGlService");
    const valued = await inventoryGl.preflightSale(connection, company_id, created_by, invoice_date, items);
    if (valued || body.settlement != null) await require("../services/reportSchemaService").assertReportSchemaReady(connection, [
      { table: "invoices", columns: ["request_id", "financial_year_id", "overall_discount_amount", "additional_discount_amount", "round_off_amount"] },
      { table: "invoice_items", columns: ["product_id", "quantity", "mrp", "discount_amount", "serial_numbers_json", "expiry_date"] },
    ]);
    else await ensureInvoiceCreationSchema();

    const party = await resolveInvoicePersistence({
      body,
      companyId: company_id,
      connection,
      creating: true,
    });

    const invoice_number = await generateInvoiceNumber(company_id, connection);

    let subtotal = 0;
    let discount_amount = 0;
    let tax_amount = 0;

    const processedItems = [];

    // ✅ VALIDATE STOCK
    for (let item of items) {

      if (!item.product_id) {
        throw invoiceCreationError(`product_id missing for ${item.name}`);
      }

      const [productRows] = await connection.query(
        "SELECT id, name, stock FROM products WHERE id=? AND company_id=? FOR UPDATE",
        [item.product_id, company_id]
      );

      if (!productRows.length) {
        throw invoiceCreationError(`Product not found: ${item.name}`);
      }

      const availableStock = productRows[0].stock;

      // mysql2 returns DECIMAL stock as text: compare fixed-point quantities,
      // never lexicographically (e.g. "10.00" < "2.00").
      const quantityMath = require("../services/inventoryValuationMath");
      if (quantityMath.operationalQuantity(availableStock).q2 < quantityMath.operationalQuantity(item.quantity).q2) {
        throw invoiceCreationError(
          `Insufficient stock for ${item.name}. Available: ${availableStock}`
        );
      }

      const qty = Number(item.quantity || 0);
      const price = Number(item.unit_price || 0);
      const mrp = Number(item.mrp || 0);
      const gst = Number(item.gst_rate || 0);
      if (!Number.isFinite(gst) || gst < 0 || gst > 100) {
        throw invoiceCreationError("GST rate is invalid");
      }
      const advanced = normalizeAdvancedItem(item, qty);

      const base = qty * price;
      const discount = calculateItemDiscount(item, base);
      const taxableBase = base - discount.discountAmount;
      const gstAmount = (taxableBase * gst) / 100;
      const total = taxableBase + gstAmount;

      subtotal += base;
      discount_amount += discount.discountAmount;
      tax_amount += gstAmount;

      processedItems.push({
        product_id: item.product_id,
        name: String(item.name || productRows[0].name).trim(),
        ...advanced,
        quantity: require("../services/inventoryValuationMath").operationalQuantity(item.quantity).sql,
        price,
        mrp,
        discount_type: discount.discountType,
        discount_value: discount.discountValue,
        discount_amount: discount.discountAmount,
        gst,
        total
      });
    }

    const invoiceLevel = calculateInvoiceLevelTotals({ subtotal, itemDiscount: discount_amount, tax: tax_amount, body });
    const cgst = tax_amount / 2;
    const sgst = tax_amount / 2;
    const igst = 0;
    const total_amount = invoiceLevel.total;
    const settlement = normalizeSettlement(body.settlement, total_amount);

    // ✅ INSERT INVOICE
    const [invoiceResult] = await connection.query(
      `INSERT INTO invoices 
      (company_id, financial_year_id, created_by, invoice_number, invoice_date, invoice_type, customer_id, customer_name, customer_phone,
       cash_customer_name, cash_customer_mobile, credit_days, due_date, shipping_address,
       subtotal, discount_amount, tax_amount, cgst, sgst, igst,
       overall_discount_type, overall_discount_value, overall_discount_amount, additional_discount_type, additional_discount_value, additional_discount_amount, round_off_amount, total_amount,
       request_id,payment_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        company_id,
        financialYear.id,
        created_by,
        invoice_number,
        invoice_date,
        party.invoiceType,
        party.customerId,
        party.customerName,
        party.customerPhone,
        party.cashCustomerName,
        party.cashCustomerMobile,
        party.creditDays,
        party.dueDate,
        party.shippingAddress,
        subtotal,
        discount_amount,
        tax_amount,
        cgst,
        sgst,
        igst,
        invoiceLevel.overall.type,
        invoiceLevel.overall.value,
        invoiceLevel.overall.amount,
        invoiceLevel.additional.type,
        invoiceLevel.additional.value,
        invoiceLevel.additional.amount,
        invoiceLevel.roundOff,
        total_amount,
        requestId,
        "UNPAID"
      ]
    );

    const invoice_id = invoiceResult.insertId;

    // ✅ INSERT ITEMS + DEDUCT STOCK
    for (let item of processedItems) {
      const [lineResult] = await connection.query(
        `INSERT INTO invoice_items 
        (invoice_id, company_id, product_id, item_name, description, quantity, unit, serial_numbers_json, batch_no, manufactured_date, expiry_date,
         unit_price, mrp, discount_type, discount_value, discount_amount, total_price, gst_rate)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invoice_id,
          company_id,
          item.product_id,
          item.name,
          item.description,
          item.quantity,
          item.unit,
          item.serials.length ? JSON.stringify(item.serials) : null,
          item.batchNo,
          item.manufacturedDate,
          item.expiryDate,
          item.price,
          item.mrp,
          item.discount_type,
          item.discount_value,
          item.discount_amount,
          item.total,
          item.gst
        ]
      );

      if (valued) await require("../services/inventoryValuationService").postMovement(connection, {
        company_id, product_id: item.product_id, actor_id: created_by,
        kind: "ISSUE", date: invoice_date, quantity: item.quantity,
        document_type: "SALES_INVOICE", document_id: String(invoice_id), source_line: String(lineResult.insertId),
        idempotency_key: `sale:${invoice_id}:${lineResult.insertId}`,
      });

      await connection.query(
        `UPDATE products 
         SET stock = stock - ? 
         WHERE id = ? AND company_id = ?`,
        [item.quantity, item.product_id, company_id]
      );
    }

    const salesJournal = await postSalesInvoiceJournal(connection, {
      id: invoice_id,
      company_id,
      created_by,
      invoice_number,
      invoice_date,
      total_amount,
      tax_amount,
      financial_year_id: financialYear.id,
    });

    let receipt = null;
    if (settlement) {
      receipt = await postReceipt(connection, {
        receipt_date: invoice_date,
        receipt_type: "CUSTOMER",
        customer_id: party.customerId,
        invoice_id,
        received_in_account_id: settlement.accountId,
        amount: settlement.amount,
        payment_method: settlement.paymentMethod,
        reference_number: settlement.referenceNumber,
        narration: `Settlement for ${invoice_number}`,
        idempotency_key: settlementIdempotencyKey(requestId, company_id, invoice_id),
      }, user, { financialYear });
    }

    return {
      message: "Invoice created & stock updated ✅",
      invoice_id,
      invoice_number,
      payment_status: receipt?.invoice_status || "UNPAID",
      sales_journal_id: salesJournal.id,
      receipt_id: receipt?.id || null,
      duplicate: false,
    };
};

exports.createInvoiceRecord = createInvoiceRecord;
exports.ensureInvoiceCreationSchema = ensureInvoiceCreationSchema;
exports.calculateInvoiceLevelTotals = calculateInvoiceLevelTotals;
exports.normalizeAdvancedItem = normalizeAdvancedItem;
exports.normalizeInvoiceType = normalizeInvoiceType;
exports.normalizeCreditDays = normalizeCreditDays;
exports.addCalendarDays = addCalendarDays;
exports.resolveInvoicePersistence = resolveInvoicePersistence;
exports.previewNextInvoiceNumber = previewNextInvoiceNumber;
exports.normalizeSettlement = normalizeSettlement;
exports.normalizeRequestId = normalizeRequestId;
exports.settlementIdempotencyKey = settlementIdempotencyKey;

const runInvoiceCreationTransaction = async ({ connection, body, user, createRecord = createInvoiceRecord }) => {
  await connection.beginTransaction();
  try {
    const invoice = await createRecord({ body, user, connection });
    if (invoice.duplicate) await connection.rollback();
    else await connection.commit();
    return invoice;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
};
exports.runInvoiceCreationTransaction = runInvoiceCreationTransaction;

const IDEMPOTENCY_LOOKUP_DELAYS_MS = Object.freeze([0, 15, 30, 60, 120, 120]);
const INVOICE_DEADLOCK_RETRY_BASE_MS = Object.freeze([25, 60]);
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const isMySqlDeadlock = (error) =>
  error?.code === "ER_LOCK_DEADLOCK" || Number(error?.errno) === 1213;
const isInvoiceRequestRace = (error) => {
  if (isMySqlDeadlock(error)) return true;
  if (error?.code !== "ER_DUP_ENTRY" && Number(error?.errno) !== 1062) return false;
  return /uq_invoices_company_request/i.test(
    `${error?.sqlMessage || ""} ${error?.message || ""}`
  );
};
const resolveCommittedInvoiceRequest = async ({
  companyId,
  requestId,
  executor = db,
  sleep = wait,
  delays = IDEMPOTENCY_LOOKUP_DELAYS_MS,
}) => {
  for (const delay of delays) {
    if (delay) await sleep(delay);
    const [existing] = await executor.query(
      `SELECT id invoice_id,invoice_number,payment_status
       FROM invoices WHERE company_id=? AND request_id=? LIMIT 1`,
      [companyId, requestId]
    );
    if (existing.length) {
      return {
        message: "Invoice request already processed",
        ...existing[0],
        duplicate: true,
      };
    }
  }
  return null;
};
exports.IDEMPOTENCY_LOOKUP_DELAYS_MS = IDEMPOTENCY_LOOKUP_DELAYS_MS;
exports.INVOICE_DEADLOCK_RETRY_BASE_MS = INVOICE_DEADLOCK_RETRY_BASE_MS;
exports.isMySqlDeadlock = isMySqlDeadlock;
exports.isInvoiceRequestRace = isInvoiceRequestRace;
exports.resolveCommittedInvoiceRequest = resolveCommittedInvoiceRequest;

const executeInvoiceCreationRequest = async ({
  body,
  user,
  connectionProvider = () => db.getConnection(),
  createRecord = createInvoiceRecord,
  resolveWinner = resolveCommittedInvoiceRequest,
  sleep = wait,
  random = Math.random,
  retryBaseDelays = INVOICE_DEADLOCK_RETRY_BASE_MS,
}) => {
  const requestId = normalizeRequestId(body.request_id);
  for (let attempt = 0; ; attempt += 1) {
    const connection = await connectionProvider();
    try {
      const invoice = await runInvoiceCreationTransaction({
        body,
        user,
        connection,
        createRecord,
      });
      return { invoice, status: invoice.duplicate ? 200 : 201 };
    } catch (error) {
      if (requestId && isInvoiceRequestRace(error)) {
        const existing = await resolveWinner({
          companyId: user.company_id,
          requestId,
        });
        if (existing) return { invoice: existing, status: 200 };
      }
      if (!requestId || !isMySqlDeadlock(error) || attempt >= retryBaseDelays.length) {
        throw error;
      }
      const jitter = Math.floor(random() * 21);
      await sleep(retryBaseDelays[attempt] + jitter);
    } finally {
      connection.release();
    }
  }
};
exports.executeInvoiceCreationRequest = executeInvoiceCreationRequest;

exports.createInvoice = async (req, res) => {
  try {
    if (req.body.settlement != null) await ensureReceiptEntrySchema();
    const result = await executeInvoiceCreationRequest({
      body: req.body,
      user: req.user,
    });
    res.status(result.status).json(result.invoice);
  } catch (error) {
    console.error("❌ CREATE ERROR:", error);
    res.status(error.status || 500).json({
      message: error.status ? error.message : "Server error",
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

exports.getNextInvoiceNumber = async (req, res) => {
  try {
    const nextInvoiceNumber = await previewNextInvoiceNumber(req.user.company_id);
    return res.json({ next_invoice_number: nextInvoiceNumber });
  } catch (error) {
    console.error("Next invoice number preview error:", error);
    return res.status(500).json({ message: "Unable to preview next invoice number" });
  }
};

/**
 * ===============================
 * 📄 GET ALL INVOICES
 * ===============================
 */
exports.getInvoices = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT
        i.*,
        COALESCE(LOWER(i.payment_status), LOWER(COALESCE(i.status, 'pending'))) AS status,
        CASE
          WHEN i.payment_status IS NULL AND LOWER(COALESCE(i.status, '')) = 'paid' THEN i.total_amount
          ELSE COALESCE(payment_totals.paid_amount, 0)
        END AS paid_amount,
        GREATEST(
          i.total_amount -
          CASE
            WHEN i.payment_status IS NULL AND LOWER(COALESCE(i.status, '')) = 'paid' THEN i.total_amount
            ELSE COALESCE(payment_totals.paid_amount, 0)
          END,
          0
        ) AS due_amount
       FROM invoices i
       LEFT JOIN (
         SELECT invoice_id, company_id, SUM(amount) AS paid_amount
         FROM payments
         GROUP BY invoice_id, company_id
       ) payment_totals
         ON payment_totals.invoice_id = i.id
        AND payment_totals.company_id = i.company_id
       WHERE i.company_id=?
       ORDER BY i.id DESC`,
      [req.user.company_id]
    );
    res.json(rows);
  } catch (error) {
    return sendUnexpectedError(req, res, error, "Invoice list");
  }
};

/**
 * ===============================
 * 🔍 GET INVOICE BY ID
 * ===============================
 */
exports.getInvoiceById = async (req, res) => {
  try {
    const { id } = req.params;
    const company_id = req.user.company_id;

    const [invoice] = await db.query(
      `SELECT
        i.*,
        COALESCE(i.customer_phone, c.phone) AS customer_phone,
        c.email AS customer_email,
        COALESCE(i.shipping_address, c.shipping_address, c.billing_address, c.address) AS customer_address,
        COALESCE(LOWER(i.payment_status), LOWER(COALESCE(i.status, 'pending'))) AS status,
        CASE
          WHEN i.payment_status IS NULL AND LOWER(COALESCE(i.status, '')) = 'paid' THEN i.total_amount
          ELSE COALESCE(payment_totals.paid_amount, 0)
        END AS paid_amount,
        GREATEST(
          i.total_amount -
          CASE
            WHEN i.payment_status IS NULL AND LOWER(COALESCE(i.status, '')) = 'paid' THEN i.total_amount
            ELSE COALESCE(payment_totals.paid_amount, 0)
          END,
          0
        ) AS due_amount
       FROM invoices i
       LEFT JOIN customers c
         ON c.id = i.customer_id
        AND c.company_id = i.company_id
       LEFT JOIN (
         SELECT invoice_id, company_id, SUM(amount) AS paid_amount
         FROM payments
         GROUP BY invoice_id, company_id
       ) payment_totals
         ON payment_totals.invoice_id = i.id
        AND payment_totals.company_id = i.company_id
       WHERE i.id=? AND i.company_id=?`,
      [id, company_id]
    );

    if (!invoice.length) {
      return res.status(404).json({ message: "Invoice not found" });
    }

    const [items] = await db.query(
      `SELECT
        ii.*,
        p.hsn AS hsn,
        p.sku AS sku
       FROM invoice_items ii
       LEFT JOIN products p
         ON p.name = ii.item_name
        AND p.company_id = ii.company_id
       WHERE ii.invoice_id=? AND ii.company_id=?
       ORDER BY ii.id ASC`,
      [id, company_id]
    );

    res.json({
      ...invoice[0],
      items
    });
  } catch (error) {
    return sendUnexpectedError(req, res, error, "Invoice read");
  }
};

/**
 * ===============================
 * 🗑 DELETE INVOICE (RESTORE STOCK)
 * ===============================
 */
exports.deleteInvoice = async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { id } = req.params;
    const company_id = req.user.company_id;

    await connection.beginTransaction();
    const [invoice] = await connection.query(
      "SELECT id,financial_year_id FROM invoices WHERE id=? AND company_id=? FOR UPDATE",
      [id, company_id]
    );

    if (!invoice.length) {
      await connection.rollback();
      return res.status(404).json({ message: "Invoice not found" });
    }
    await requireFinancialYearForMutation(company_id, invoice[0].financial_year_id, connection);

    const [financialLinks] = await connection.query(
      `SELECT
         EXISTS(SELECT 1 FROM journal_entries WHERE company_id=? AND source_type='sales_invoice' AND source_id=?) has_sales_journal,
         EXISTS(SELECT 1 FROM payments WHERE company_id=? AND invoice_id=?) has_payments`,
      [company_id, id, company_id, id]
    );
    if (financialLinks[0]?.has_sales_journal || financialLinks[0]?.has_payments) {
      await connection.rollback();
      return res.status(409).json({
        code: "POSTED_INVOICE_DELETE_NOT_ALLOWED",
        message: "A financially posted invoice cannot be deleted; a reversal workflow is required",
      });
    }

    const [items] = await connection.query(
      "SELECT * FROM invoice_items WHERE invoice_id=? AND company_id=?",
      [id, company_id]
    );

    // 🔁 RESTORE STOCK
    for (let item of items) {
      if (item.product_id) {
        await connection.query("UPDATE products SET stock = stock + ? WHERE id=? AND company_id=?", [item.quantity, item.product_id, company_id]);
      } else {
        await connection.query("UPDATE products SET stock = stock + ? WHERE name=? AND company_id=?", [item.quantity, item.item_name, company_id]);
      }
    }

    await connection.query(
      "DELETE FROM invoices WHERE id=? AND company_id=?",
      [id, company_id]
    );

    await connection.commit();
    res.json({ message: "Invoice deleted & stock restored ✅" });

  } catch (error) {
    await connection.rollback();
    res.status(error.status || 500).json({ message: error.status ? error.message : "Server error", ...(error.code ? { code: error.code } : {}) });
  } finally {
    connection.release();
  }
};

/**
 * ===============================
 * ✏️ UPDATE INVOICE (BASIC)
 * ===============================
 */
exports.updateInvoice = async (req, res) => {
  const connection = await db.getConnection();

  try {
    await ensureInvoiceMrpColumns();
    await ensureInvoiceDiscountColumns();
    rejectClientFinancialYear(req.body);

    const { id } = req.params;
    const company_id = req.user.company_id;
    const { invoice_date, items } = req.body;

    if (!invoice_date || !items?.length) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    await ensureInvoiceStatusColumn();
    await connection.beginTransaction();

    const [invoiceRows] = await connection.query(
      `SELECT id, status, invoice_type, customer_id, customer_name, customer_phone,
              cash_customer_name, cash_customer_mobile, credit_days, due_date, shipping_address,
              financial_year_id
       FROM invoices WHERE id=? AND company_id=? FOR UPDATE`,
      [id, company_id]
    );

    if (!invoiceRows.length) {
      await connection.rollback();
      return res.status(404).json({ message: "Invoice not found" });
    }

    await requireFinancialYearForMutation(company_id, invoiceRows[0].financial_year_id, connection);

    const [postedRows] = await connection.query(
      `SELECT id FROM journal_entries
       WHERE company_id=? AND source_type='sales_invoice' AND source_id=? LIMIT 1`,
      [company_id, id]
    );
    if (postedRows.length) {
      await connection.rollback();
      return res.status(409).json({
        code: "POSTED_INVOICE_EDIT_NOT_ALLOWED",
        message: "A financially posted invoice cannot be edited; a reversal workflow is required",
      });
    }
    const financialYear = await requireFinancialYearForPosting(company_id, invoice_date, connection);

    const party = await resolveInvoicePersistence({
      body: req.body,
      companyId: company_id,
      connection,
      existing: invoiceRows[0],
    });

    const [oldItems] = await connection.query(
      "SELECT * FROM invoice_items WHERE invoice_id=? AND company_id=?",
      [id, company_id]
    );

    for (const item of oldItems) {
      if (item.product_id) {
        await connection.query("UPDATE products SET stock = stock + ? WHERE id=? AND company_id=?", [Number(item.quantity || 0), item.product_id, company_id]);
      } else {
        await connection.query("UPDATE products SET stock = stock + ? WHERE name=? AND company_id=?", [Number(item.quantity || 0), item.item_name, company_id]);
      }
    }

    let subtotal = 0;
    let discount_amount = 0;
    let tax_amount = 0;
    const processedItems = [];

    for (const item of items) {
      const name = String(item.name || item.item_name || "").trim();
      const qty = Number(item.quantity || 0);
      const price = Number(item.unit_price || item.price || 0);
      const mrp = Number(item.mrp || 0);
      const gst = Number(item.gst_rate || item.gst || 0);

      if (!name || qty <= 0) {
        await connection.rollback();
        return res.status(400).json({ message: "Please enter valid invoice items" });
      }

      const productId = Number(item.product_id || 0);
      const [productRows] = productId > 0
        ? await connection.query("SELECT id, name, stock FROM products WHERE id=? AND company_id=? LIMIT 1 FOR UPDATE", [productId, company_id])
        : await connection.query("SELECT id, name, stock FROM products WHERE name=? AND company_id=? LIMIT 1 FOR UPDATE", [name, company_id]);

      if (!productRows.length) {
        await connection.rollback();
        return res.status(400).json({ message: `Product not found: ${name}` });
      }

      if (Number(productRows[0].stock || 0) < qty) {
        await connection.rollback();
        return res.status(400).json({
          message: `Insufficient stock for ${name}. Available: ${productRows[0].stock}`
        });
      }

      const base = qty * price;
      const discount = calculateItemDiscount(item, base);
      const taxableBase = base - discount.discountAmount;
      const gstAmount = (taxableBase * gst) / 100;
      const total = taxableBase + gstAmount;
      if (!Number.isFinite(gst) || gst < 0 || gst > 100) {
        await connection.rollback();
        return res.status(400).json({ message: "GST rate is invalid" });
      }
      const advanced = normalizeAdvancedItem(item, qty);

      subtotal += base;
      discount_amount += discount.discountAmount;
      tax_amount += gstAmount;

      processedItems.push({
        product_id: productRows[0].id,
        name,
        ...advanced,
        quantity: qty,
        price,
        mrp,
        discount_type: discount.discountType,
        discount_value: discount.discountValue,
        discount_amount: discount.discountAmount,
        gst,
        total
      });
    }

    const invoiceLevel = calculateInvoiceLevelTotals({ subtotal, itemDiscount: discount_amount, tax: tax_amount, body: req.body });
    const total_amount = invoiceLevel.total;
    const [paymentRows] = await connection.query(
      `SELECT COALESCE(SUM(amount), 0) AS paid_amount
       FROM payments
       WHERE invoice_id=? AND company_id=?`,
      [id, company_id]
    );
    const paymentSum = Number(paymentRows[0]?.paid_amount || 0);
    const wasMarkedPaid =
      String(invoiceRows[0]?.status || "").toLowerCase() === "paid";
    const paidAmount = paymentSum > 0 || !wasMarkedPaid ? paymentSum : total_amount;

    if (paidAmount > total_amount) {
      await connection.rollback();
      return res.status(400).json({
        message: "Invoice total cannot be less than amount already received"
      });
    }

    const status =
      paidAmount >= total_amount && total_amount > 0
        ? "paid"
        : paidAmount > 0
        ? "partial"
        : "pending";

    await connection.query(
      `UPDATE invoices
       SET invoice_date=?, invoice_type=?, customer_id=?, customer_name=?, customer_phone=?,
           cash_customer_name=?, cash_customer_mobile=?, credit_days=?, due_date=?, shipping_address=?,
           subtotal=?, discount_amount=?, tax_amount=?, cgst=?, sgst=?, igst=?,
           overall_discount_type=?, overall_discount_value=?, overall_discount_amount=?, additional_discount_type=?, additional_discount_value=?, additional_discount_amount=?, round_off_amount=?, total_amount=?, status=?, financial_year_id=?
       WHERE id=? AND company_id=?`,
      [
        invoice_date,
        party.invoiceType,
        party.customerId,
        party.customerName,
        party.customerPhone,
        party.cashCustomerName,
        party.cashCustomerMobile,
        party.creditDays,
        party.dueDate,
        party.shippingAddress,
        subtotal,
        discount_amount,
        tax_amount,
        tax_amount / 2,
        tax_amount / 2,
        0,
        invoiceLevel.overall.type,
        invoiceLevel.overall.value,
        invoiceLevel.overall.amount,
        invoiceLevel.additional.type,
        invoiceLevel.additional.value,
        invoiceLevel.additional.amount,
        invoiceLevel.roundOff,
        total_amount,
        status,
        financialYear.id,
        id,
        company_id
      ]
    );

    await connection.query(
      "DELETE FROM invoice_items WHERE invoice_id=? AND company_id=?",
      [id, company_id]
    );

    for (const item of processedItems) {
      await connection.query(
        `INSERT INTO invoice_items
        (invoice_id, company_id, product_id, item_name, description, quantity, unit, serial_numbers_json, batch_no, manufactured_date, expiry_date,
         unit_price, mrp, discount_type, discount_value, discount_amount, total_price, gst_rate)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, company_id, item.product_id, item.name, item.description, item.quantity, item.unit,
          item.serials.length ? JSON.stringify(item.serials) : null, item.batchNo, item.manufacturedDate, item.expiryDate,
          item.price, item.mrp, item.discount_type, item.discount_value, item.discount_amount, item.total, item.gst]
      );

      await connection.query(
        "UPDATE products SET stock = stock - ? WHERE id=? AND company_id=?",
        [item.quantity, item.product_id, company_id]
      );
    }

    await connection.commit();
    res.json({ message: "Invoice updated", status });
  } catch (error) {
    await connection.rollback();
    console.error("Update invoice error:", error);
    res.status(error.status || 500).json({
      message: error.status ? error.message : "Server error",
      ...(error.code ? { code: error.code } : {}),
      ...(error.status ? {} : { error: error.message }),
    });
  } finally {
    connection.release();
  }
};

exports.getPartyItemRate = async (req, res) => {
  try {
    const companyId = req.user.company_id;
    const customerId = Number(req.query.customer_id);
    const productId = Number(req.query.product_id);
    if (!Number.isSafeInteger(customerId) || customerId <= 0 || !Number.isSafeInteger(productId) || productId <= 0) {
      return res.status(400).json({ message: "Valid customer_id and product_id are required" });
    }
    const [products] = await db.query(
      "SELECT id, sellingPrice FROM products WHERE id=? AND company_id=? AND status='Active' LIMIT 1",
      [productId, companyId]
    );
    if (!products.length) return res.status(404).json({ message: "Product not found" });
    const [history] = await db.query(
      `SELECT ii.unit_price
       FROM invoice_items ii
       INNER JOIN invoices i ON i.id=ii.invoice_id AND i.company_id=ii.company_id
       WHERE ii.company_id=? AND i.customer_id=? AND ii.product_id=?
         AND LOWER(COALESCE(i.status,'pending')) <> 'cancelled'
       ORDER BY i.invoice_date DESC, i.id DESC, ii.id DESC LIMIT 1`,
      [companyId, customerId, productId]
    );
    return res.json({
      rate: Number(history[0]?.unit_price ?? products[0].sellingPrice ?? 0),
      source: history.length ? "customer_history" : "product",
    });
  } catch (error) {
    console.error("Party item rate error:", error);
    return res.status(500).json({ message: "Unable to resolve item rate" });
  }
};

/**
 * ===============================
 * 🔄 UPDATE STATUS
 * ===============================
 */
exports.updateInvoiceStatus = async (req, res) => {
  const { id } = req.params;
  const requestedStatus = String(req.body.status || "").toLowerCase();
  const statusMap = {
    paid: "paid",
    pending: "pending",
    partial: "partial",
    "partial paid": "partial"
  };
  const status = statusMap[requestedStatus];
  const company_id = req.user.company_id;

  if (!status) {
    return res.status(400).json({ message: "Invalid invoice status" });
  }

  const connection = await db.getConnection();
  try {
    await ensureInvoiceStatusColumn();
    await connection.beginTransaction();
    const [invoiceRows] = await connection.query(
      "SELECT id,financial_year_id FROM invoices WHERE id=? AND company_id=? FOR UPDATE",
      [id, company_id]
    );
    if (!invoiceRows.length) { await connection.rollback(); return res.status(404).json({ message: "Invoice not found" }); }
    await requireFinancialYearForMutation(company_id, invoiceRows[0].financial_year_id, connection);
    const [result] = await connection.query(
      "UPDATE invoices SET status=? WHERE id=? AND company_id=? AND payment_status IS NULL",
      [status, id, company_id]
    );

    if (result.affectedRows === 0) {
      await connection.rollback();
      return res.status(409).json({
        code: "PAYMENT_STATUS_MANUAL_UPDATE_NOT_ALLOWED",
        message: "Payment status for a classified invoice is derived from settlement records",
      });
    }

    await connection.commit();
    res.json({ message: "Status updated" });
  } catch (error) {
    await connection.rollback();
    res.status(error.status || 500).json({ message: error.status ? error.message : "Server error", ...(error.code ? { code: error.code } : {}) });
  } finally {
    connection.release();
  }
};

/**
 * ===============================
 * 📄 GENERATE PDF (BASIC)
 * ===============================
 */
exports.generateInvoicePDF = async (req, res) => {
  res.json({ message: "PDF generation coming soon" });
};

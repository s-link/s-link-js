// このファイルは tools/build-function-table.mjs が生成する。手で編集しない。
// 元の文書: S-LiNK 2.0 機能表 版 0.5

/**
 * @typedef {object} FieldDef
 * @property {string} name
 * @property {import('../codec/integers.js').IntType} type
 * @property {boolean} scaled 指数（exponent）を適用する欄か
 */

/**
 * @typedef {object} FunctionDef
 * @property {number} id
 * @property {string} name
 * @property {string} [ja]
 * @property {string} [en]
 * @property {'read'|'write'} access
 * @property {'adc'|'quantity'|'boolean'|'color'} kind
 * @property {string|null} unit
 * @property {FieldDef[]} fields
 */

/** @type {{specVersion: string, revision: number, functions: FunctionDef[]}} */
export const FUNCTION_TABLE = {
  specVersion: "0.5",
  revision: 1,
  functions: [
    { id: 0x0100, name: "DIGITAL_IN", ja: "デジタル入力", en: "Digital input", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x0101, name: "DIGITAL_IN_PU", ja: "デジタル入力（プルアップ）", en: "Digital input, pull-up", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x0102, name: "ANALOG_IN", ja: "アナログ入力", en: "Analog input", access: "read", kind: "adc", unit: null, fields: [{ name: "value", type: "U28", scaled: false }] },
    { id: 0x0200, name: "VOLT", ja: "電圧", en: "Voltage", access: "read", kind: "quantity", unit: "V", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0201, name: "VOLT_RMS", ja: "電圧（実効値）", en: "Root mean square voltage", access: "read", kind: "quantity", unit: "V", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0202, name: "CURRENT", ja: "電流", en: "Current", access: "read", kind: "quantity", unit: "A", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0203, name: "CURRENT_RMS", ja: "電流（実効値）", en: "Root mean square current", access: "read", kind: "quantity", unit: "A", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0204, name: "RESIST", ja: "抵抗", en: "Resistance", access: "read", kind: "quantity", unit: "ohm", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0205, name: "CAP", ja: "静電容量", en: "Capacitance", access: "read", kind: "quantity", unit: "F", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0206, name: "IND", ja: "インダクタンス", en: "Inductance", access: "read", kind: "quantity", unit: "H", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0207, name: "POWER", ja: "電力", en: "Power", access: "read", kind: "quantity", unit: "W", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0208, name: "ENERGY", ja: "電力量", en: "Energy", access: "read", kind: "quantity", unit: "J", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0209, name: "EFIELD", ja: "電界", en: "Electric field", access: "read", kind: "quantity", unit: "V/m", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x020a, name: "MAG", ja: "磁束密度", en: "Magnetic flux density", access: "read", kind: "quantity", unit: "T", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
    { id: 0x020b, name: "FREQ", ja: "周波数", en: "Frequency", access: "read", kind: "quantity", unit: "Hz", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x020c, name: "GATE_TIME", ja: "通過時間", en: "Gate time", access: "read", kind: "quantity", unit: "s", fields: [{ name: "duration", type: "U28", scaled: true }, { name: "count", type: "U14", scaled: false }] },
    { id: 0x0300, name: "ILLUM", ja: "明るさ", en: "Illuminance", access: "read", kind: "quantity", unit: "lx", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0301, name: "UV", ja: "紫外線", en: "Ultraviolet index", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x0302, name: "WAVELENGTH", ja: "波長", en: "Wavelength", access: "read", kind: "quantity", unit: "nm", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x0303, name: "REFRACT", ja: "屈折率", en: "Refractive index", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0304, name: "TEMP", ja: "温度", en: "Temperature", access: "read", kind: "quantity", unit: "degC", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0305, name: "HUMID", ja: "湿度", en: "Humidity", access: "read", kind: "quantity", unit: "percentRH", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x0306, name: "PRESS", ja: "気圧", en: "Pressure", access: "read", kind: "quantity", unit: "hPa", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0307, name: "DIFF_PRESS", ja: "差圧", en: "Differential pressure", access: "read", kind: "quantity", unit: "hPa", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0308, name: "CO2", ja: "二酸化炭素", en: "Carbon dioxide", access: "read", kind: "quantity", unit: "ppm", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0309, name: "O2", ja: "酸素", en: "Oxygen", access: "read", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x030a, name: "PH", ja: "pH", en: "pH", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x030b, name: "ORP", ja: "酸化還元電位", en: "Redox potential", access: "read", kind: "quantity", unit: "V", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x030c, name: "DO", ja: "溶存酸素", en: "Dissolved oxygen", access: "read", kind: "quantity", unit: "mg/L", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x030d, name: "TURB", ja: "濁度", en: "Turbidity", access: "read", kind: "quantity", unit: "FNU", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x030e, name: "EC", ja: "導電率", en: "Conductivity", access: "read", kind: "quantity", unit: "S/m", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0400, name: "DIST", ja: "距離", en: "Distance", access: "read", kind: "quantity", unit: "mm", fields: [{ name: "value", type: "U28", scaled: true }] },
    { id: 0x0401, name: "DISP", ja: "変位", en: "Displacement", access: "read", kind: "quantity", unit: "mm", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0402, name: "SPEED", ja: "速度", en: "Velocity", access: "read", kind: "quantity", unit: "m/s", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0403, name: "ACCEL", ja: "加速度", en: "Acceleration", access: "read", kind: "quantity", unit: "m/s2", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
    { id: 0x0404, name: "GYRO", ja: "角速度", en: "Angular rate", access: "read", kind: "quantity", unit: "deg/s", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
    { id: 0x0405, name: "ANG_ACCEL", ja: "角加速度", en: "Angular acceleration", access: "read", kind: "quantity", unit: "deg/s2", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
    { id: 0x0406, name: "FORCE", ja: "力", en: "Force", access: "read", kind: "quantity", unit: "N", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0407, name: "TORQUE", ja: "トルク", en: "Torque", access: "read", kind: "quantity", unit: "N·m", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0408, name: "STRAIN", ja: "ひずみ", en: "Strain", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x0409, name: "MASS", ja: "質量", en: "Mass", access: "read", kind: "quantity", unit: "kg", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x040a, name: "ENCODER", ja: "回転量", en: "Rotation", access: "read", kind: "quantity", unit: "deg", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x040b, name: "POSITION", ja: "位置", en: "Position", access: "read", kind: "quantity", unit: "mm", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
    { id: 0x040c, name: "GEO_POSITION", ja: "緯度・経度", en: "Geographic position", access: "read", kind: "quantity", unit: "deg", fields: [{ name: "latitude", type: "S35", scaled: true }, { name: "longitude", type: "S35", scaled: true }] },
    { id: 0x0500, name: "BUTTON", ja: "ボタン", en: "Button", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x0501, name: "POT", ja: "つまみの位置", en: "Potentiometer", access: "read", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x0502, name: "PIR", ja: "人の検知", en: "Passive infrared motion detection", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x0503, name: "PROXIMITY", ja: "近接", en: "Proximity", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x0504, name: "MAGNET_NEAR", ja: "磁気近接", en: "Magnet proximity", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x0505, name: "HEART", ja: "心拍", en: "Heart rate", access: "read", kind: "quantity", unit: "bpm", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x1000, name: "LEVEL", ja: "出力の強さ", en: "Output level", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x1001, name: "SERVO", ja: "サーボモーター", en: "Servo motor", access: "write", kind: "quantity", unit: "deg", fields: [{ name: "angle", type: "U14", scaled: true }] },
    { id: 0x1002, name: "VOLT_OUT", ja: "電圧を出す", en: "Voltage output", access: "write", kind: "quantity", unit: "V", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x1003, name: "RELAY", ja: "制御スイッチ（リレー）", en: "Relay", access: "write", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x1004, name: "MOTOR", ja: "モーター", en: "Motor", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "S28", scaled: true }] },
    { id: 0x1005, name: "PUMP", ja: "ポンプ", en: "Pump", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x1006, name: "FAN", ja: "送風", en: "Fan", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x1007, name: "VIBRATOR", ja: "振動", en: "Vibration", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x1008, name: "ELECTROMAG", ja: "電磁石", en: "Electromagnet", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
    { id: 0x1009, name: "SOLENOID", ja: "押し出し", en: "Solenoid", access: "write", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
    { id: 0x100a, name: "STEPPER", ja: "ステッピングモーター", en: "Stepper", access: "write", kind: "quantity", unit: "deg", fields: [{ name: "angle", type: "S28", scaled: true }, { name: "speed", type: "U14", scaled: false }] },
    { id: 0x100b, name: "RGB", ja: "フルカラー LED", en: "RGB LED", access: "write", kind: "color", unit: null, fields: [{ name: "index", type: "U14", scaled: false }, { name: "r", type: "U7", scaled: false }, { name: "g", type: "U7", scaled: false }, { name: "b", type: "U7", scaled: false }] },
    { id: 0x100c, name: "HEATER", ja: "加熱・冷却", en: "Heater / cooler", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "S28", scaled: true }] },
  ],
};

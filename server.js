const express  = require('express');
const bcrypt   = require('bcryptjs');
const mongoose = require('mongoose');
const path     = require('path');
const fs       = require('fs');
const crypto   = require('crypto');

const app  = express();
app.set('trust proxy', true);
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('❌ متغيّر البيئة MONGODB_URI غير مضبوط. يجب ضبطه من إعدادات Railway (Variables) قبل التشغيل.');
  process.exit(1);
}

// ══ MongoDB Schema ══
const recordSchema = new mongoose.Schema({}, { strict: false, timestamps: true });
const userSchema = new mongoose.Schema({
  username:   { type: String, required: true, unique: true },
  password:   { type: String, required: true },
  fullName:   { type: String, required: true },
  role:       { type: String, required: true },
  department: { type: String, default: '' },
}, { timestamps: true });

const User = mongoose.model('User', userSchema);

// ══ سجل تاريخي (Audit Log): يحفظ نسخة من أي سجل قبل كل تعديل أو حذف، لإتاحة الاسترجاع لاحقاً ══
const recordHistorySchema = new mongoose.Schema({
  table: String, record_id: String, snapshot: mongoose.Schema.Types.Mixed,
  action: String, // 'update' أو 'delete'
  changed_by: String, changed_at: { type: Date, default: Date.now }
});
const RecordHistory = mongoose.model('RecordHistory', recordHistorySchema);
// الجداول التي يُفعَّل لها السجل التاريخي حالياً (يمكن توسيعها لاحقاً)
const HISTORY_TABLES = ['participants'];

// ══ توليد رقم مرجعي فريد لطلبات إقامة النشاط (لتتبّع الطالب لطلبه) ══
function genRefCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return 'AR-' + s;
}

// بناء سجل «الأنشطة الطلابية» المُرحَّل من طلب معتمد (نفس منطق الواجهة buildStudentActivityRecord)
function buildActivityRecordFromRequest(req, categories) {
  return {
    title:          req.title || '',
    organizer:      req.organizer || '',
    activity_type:  req.type || '',
    date:           req.activity_date || '',
    students_count: '',
    staff_names:    '',
    leaders_names:  '',
    external_party: req.guests === 'نعم' ? 'نعم' : 'لا',
    ext_name:       req.ext_name || '',
    ext_people:     req.ext_people || '',
    rating:         '',
    categories:     categories,
    request_id:     String(req._id),
    source:         `مُرحَّل من طلب نشاط رقم ${req._id} — ${req.title}`,
    completed:      false
  };
}

// بناء سجل «أسماء الطلبة المشاركين» المُرحَّل من طلب معتمد (بالحقول المشتركة فقط، بدون طلبة بعد)
function buildParticipantsRecordFromRequest(req) {
  return {
    activity:     req.title || '',
    date:         req.activity_date || '',
    organizer:    req.organizer || '',
    eval_num:     '',
    students:     [],
    supervisors:  '',
    staff:        '',
    max_capacity: null,
    request_id:   String(req._id),
    source:       `مُرحَّل من طلب نشاط رقم ${req._id} — ${req.title}`,
  };
}

// بناء سجل «استبانة تقييم فعالية» المُرحَّل من طلب معتمد (بالحقول المشتركة فقط، بدون إجابات بعد)
function buildEvalRecordFromRequest(req) {
  return {
    activity:   req.title || '',
    date:       req.activity_date || '',
    organizer:  req.organizer || '',
    responses:  [],
    request_id: String(req._id),
    source:     `مُرحَّل من طلب نشاط رقم ${req._id} — ${req.title}`,
  };
}

// دوائر العمادة (يجب أن تطابق حرفياً قائمة DEANSHIP_DEPTS في public/app.js)
const DEANSHIP_DEPTS = [
  'دائرة الهيئات والخدمات الطلابية',
  'دائرة الرعاية الصحية',
  'دائرة الإرشاد الطلابي',
  'دائرة النشاطات الرياضية',
  'دائرة المنازل الداخلية',
  'دائرة الخدمات الفنية والتطوير',
  'دائرة النشاطات الثقافية والحزبية',
  'مكتب شؤون الطلبة الدوليين',
  'اتحاد طلبة الجامعة الأردنية'
];

// الدائرة الوحيدة المخوَّلة بالموافقة/الرفض على طلبات حجز أماكنها
const FACILITIES_DEPT = 'دائرة الخدمات الفنية والتطوير';
const SPORTS_DEPT = 'دائرة النشاطات الرياضية';
// الأماكن الخاضعة لموافقة مدير دائرة الخدمات الفنية والتطوير
const FACILITIES_PLACES = ['مدرج الحسن بن طلال','مدرج الأردن','قاعة الإعلام والاتصال','قاعة المعارض الكبرى','قاعة معاذ الكساسبة','قاعة اجتماعات العمادة','حديقة العمادة الداخلية','حديقة العمادة الخارجية','بهو مدرج الحسن'];
// الأماكن الخاضعة لموافقة مدير دائرة النشاطات الرياضية
const SPORTS_PLACES = ['الصالة الرياضية','استاد الجامعة','صالة التايكواندو','مضمار استاد الجامعة'];
// نفس قائمة الأماكن الكاملة تُستخدم أيضاً في نموذج «حجز القاعات» اليدوي — مصدر واحد مشترك
const HALLS_LIST = [...FACILITIES_PLACES, ...SPORTS_PLACES];
const AR_WEEKDAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];
function weekdayNameFromDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'T00:00:00');
  if (isNaN(d.getTime())) return '';
  return AR_WEEKDAYS[d.getDay()] || '';
}

const TABLES = [
  'students','achievements',
  'governance','student_activities','student_activities_external','workshops','initiatives','external_acts','competitions',
  'student_honors','community_svc','staff_committees','awareness','expert_acts',
  'staff_training','staff_innovation','staff_honors','uni_committees',
  'environment','dialogues','campaigns',
  'activity_requests','announcements','hall_bookings',
  'participants','committees','meeting_invites','meeting_minutes','activity_evaluations'
];

const models = {};
TABLES.forEach(t => {
  models[t] = mongoose.model(t, new mongoose.Schema({}, { strict:false, timestamps:true }));
});

// ══ بند مؤقت: التفوق الفني — نموذج مستقل تماماً (ليس ضمن TABLES/CRUD العام)
// لسهولة إزالته لاحقاً بالكامل بمجرد حذف هذا القسم + سطر الشريط الجانبي + صفحة talent.html
// الوصول لبياناته مقصور على admin فقط (وفق الطلب) ══
const TalentApp = mongoose.model('talent_excellence', new mongoose.Schema({}, { strict:false, timestamps:true }));
const TalentSettings = mongoose.model('talent_excellence_settings', new mongoose.Schema({}, { strict:false }));
function genTalentRef() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i=0;i<6;i++) s += chars[Math.floor(Math.random()*chars.length)];
  return 'TE-' + s;
}

// ══ بند مؤقت: التفوق الرياضي — نموذج مستقل تماماً (بنفس معمارية التفوق الفني أعلاه)
// لسهولة إزالته لاحقاً بالكامل بمجرد حذف هذا القسم + سطر الشريط الجانبي + صفحة sports.html
// الوصول لبياناته مقصور على admin فقط ══
const SportsApp = mongoose.model('sports_excellence', new mongoose.Schema({}, { strict:false, timestamps:true }));

// ══ اختبار اللياقة البدنية — جداول المئينات (Percentile Norms) لكل جنس، 5 مهارات × 19 نقطة (من 95% إلى 5%) ══
const FITNESS_PERCENTILES = [95,90,85,80,75,70,65,60,55,50,45,40,35,30,25,20,15,10,5];
const FITNESS_SKILLS = [
  { key: 'm_ball',    label: 'رمي الكرة الطبية',  unit: 'متر',   higherIsBetter: true  },
  { key: 'long_jump', label: 'الوثب الطويل',       unit: 'متر',   higherIsBetter: true  },
  { key: 'sit_reach', label: 'مرونة الجذع',        unit: 'سم',    higherIsBetter: true  },
  { key: 'shuttle',   label: 'الجري المكوكي',       unit: 'ثانية', higherIsBetter: false },
  { key: 'endurance', label: 'التحمل',              unit: 'ثانية', higherIsBetter: false },
];
const FITNESS_TABLES = {
  'ذكر': {
    m_ball:    [4.70,4.46,4.20,4.15,4.05,4.00,3.95,3.90,3.88,3.80,3.70,3.61,3.60,3.47,3.40,3.35,3.20,3.15,3.05],
    long_jump: [2.70,2.60,2.50,2.50,2.45,2.40,2.40,2.35,2.30,2.30,2.25,2.20,2.15,2.13,2.10,2.03,2.00,1.90,1.80],
    sit_reach: [50.00,48.00,46.30,45.00,44.00,43.00,42.00,41.00,40.00,39.00,38.10,37.00,36.30,35.40,34.00,32.00,31.00,30.00,26.90],
    shuttle:   [8.25,8.45,8.51,8.57,8.63,8.72,8.78,8.82,8.89,8.94,9.06,9.07,9.13,9.24,9.27,9.48,9.58,9.77,10.08],
    endurance: [5.43,5.59,6.03,6.10,6.22,6.31,6.38,6.49,6.58,7.01,7.12,7.21,7.35,7.45,8.07,8.32,8.42,9.10,10.06],
  },
  'أنثى': {
    m_ball:    [3.55,3.24,3.20,3.10,3.08,3.00,3.00,2.95,2.90,2.80,2.80,2.70,2.65,2.60,2.50,2.47,2.40,2.31,2.25],
    long_jump: [1.95,1.90,1.89,1.83,1.75,1.70,1.65,1.65,1.60,1.60,1.60,1.55,1.50,1.50,1.50,1.45,1.40,1.31,1.30],
    sit_reach: [46.00,45.00,44.00,43.00,42.00,41.00,40.00,39.00,38.00,38.00,37.00,35.80,35.00,34.00,33.00,32.00,29.30,29.00,25.00],
    shuttle:   [9.08,9.31,9.53,9.77,9.93,10.06,10.15,10.23,10.33,10.43,10.51,10.70,10.87,10.98,11.23,11.37,11.73,11.85,12.06],
    endurance: [8.38,8.60,9.20,9.42,10.00,10.23,10.36,10.44,10.54,11.16,11.23,11.36,11.47,11.55,12.06,12.21,12.54,13.24,13.52],
  },
};

// يحوّل قيمة خام لمهارة واحدة إلى مئين (0-100)، بالاستيفاء الخطي بين أقرب نقطتين، مع تقييد الحدّين الأعلى/الأدنى عند تجاوز الجدول
function fitnessPercentileFor(rawValue, tableColumn, higherIsBetter) {
  const v = parseFloat(rawValue);
  if (isNaN(v)) return null;
  const scores = tableColumn.map(x => higherIsBetter ? x : -x);
  const score = higherIsBetter ? v : -v;
  if (score >= scores[0]) return 100;
  if (score <= scores[scores.length - 1]) return 0;
  for (let i = 0; i < scores.length - 1; i++) {
    const s1 = scores[i], p1 = FITNESS_PERCENTILES[i];
    const s2 = scores[i+1], p2 = FITNESS_PERCENTILES[i+1];
    if (score <= s1 && score >= s2) {
      if (s1 === s2) return p1;
      return p2 + (score - s2) / (s1 - s2) * (p1 - p2);
    }
  }
  return 0;
}

// يحسب علامة اختبار اللياقة النهائية (من 50) من القياسات الخام الخمس + جنس الطالب، أو null إن لم تكتمل المهارات الخمس بعد
function computeFitnessScore(measurements, gender) {
  const table = FITNESS_TABLES[gender] || FITNESS_TABLES['ذكر'];
  let sum = 0;
  for (const s of FITNESS_SKILLS) {
    const v = measurements ? measurements[s.key] : null;
    if (v == null || v === '') return null;
    const pct = fitnessPercentileFor(v, table[s.key], s.higherIsBetter);
    if (pct == null) return null;
    sum += pct;
  }
  const avg = sum / 5;      // من 100 — متوسط المئينات الخمسة
  const final = avg / 2;    // من 50 — بنفس آلية "اختبار فحص القدرات" الحالية
  return Math.round(final * 100) / 100;
}
const SportsSettings = mongoose.model('sports_excellence_settings', new mongoose.Schema({}, { strict:false }));
// إعدادات عامة على مستوى النظام كله (وليست خاصة بنظام معيّن) — تُستخدَم حالياً للتحكّم بإظهار/إخفاء قسمَي
// "التفوق الفني" و"التفوق الرياضي" بالقائمة الجانبية للجميع، بما أنهما يُستخدَمان موسمياً مرة كل عام فقط
const SystemSettings = mongoose.model('system_settings', new mongoose.Schema({}, { strict:false }));
// قائمة الطلبة المقبولين بنظام تقسيط الرسوم الجامعية — كل عنصر: { university_id, name, college }
// تُدار من قِبل admin (لصق/استبدال القائمة دفعة واحدة عند وصولها من الشؤون المالية)، ويُستعلَم عنها
// علناً بدون تسجيل دخول عبر صفحة /installment.html بإدخال الرقم الجامعي فقط
const InstallmentPlan = mongoose.model('installment_plan', new mongoose.Schema({}, { strict:false, timestamps:true }));
function genSportsRef() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i=0;i<6;i++) s += chars[Math.floor(Math.random()*chars.length)];
  return 'SP-' + s;
}
// نوع نموذج التفوق الرياضي: أوصاف النماذج الثمانية الحالية (مطابقة تماماً لنماذج شهادة التفوق الرياضي)
const SPORTS_NOMINATION_LABELS = {
  1: 'لاعب منتخب وطني مثّل الأردن',
  2: 'لاعب منتخب وطني',
  3: 'منتخب مدرسي مثّل الأردن',
  4: 'لاعب نادي – ألعاب جماعية (المراكز الثلاثة الأولى)',
  5: 'لاعب نادي – ألعاب جماعية (المركز الرابع فما فوق)',
  6: 'لاعب نادي – ألعاب فردية (المراكز الثلاثة الأولى)',
  7: 'منتخب مديرية التربية والتعليم',
  8: 'فريق مدرسي',
};
const SPORTS_NOMINATION_NUM_BY_LABEL = Object.fromEntries(Object.entries(SPORTS_NOMINATION_LABELS).map(([n,l]) => [l, Number(n)]));
// جدول احتساب علامة "نوع نموذج التفوق الرياضي" (من 20) — بعض النماذج علامتها ثابتة، وبعضها يعتمد على المركز
// المُسجَّل في شهادة النموذج المرتبطة بالطلب (النماذج 4، 6، 7)؛ يُقرأ المركز من سجل الشهادة نفسه دائماً
const SPORTS_MODEL_RANK_SCORES = {
  1: { fixed: 20 },
  2: { fixed: 19 },
  3: { fixed: 16 },
  4: { 'الأول': 17, 'الثاني': 16, 'الثالث': 14 },
  5: { fixed: 13 },
  6: { 'الأول': 17, 'الثاني': 16, 'الثالث': 14 },
  7: { 'الأول': 14, 'الثاني': 13, 'الثالث': 11, 'الرابع فما فوق': 10 },
  8: { fixed: 10 },
};
function computeSportsNominationScore(modelNumber, rank) {
  const entry = SPORTS_MODEL_RANK_SCORES[modelNumber];
  if (!entry) return null;
  if (entry.fixed != null) return entry.fixed;
  return (rank && entry[rank] != null) ? entry[rank] : null;
}
const SPORTS_GAME_TYPES = ['كرة الطائرة','كرة السلة','كرة اليد','كرة القدم','كرة الطاولة','ألعاب القوى','التايكوندو','الكراتيه','الريشة الطائرة','الشطرنج','التنس'];

// ══ نماذج شهادات التفوق الرياضي (تُعبَّأ وتُطبَع من قِبل الجهة المانحة/الطالب قبل تقديم الطلب، ثم تُربَط بالطلب عبر رقم مرجعي فريد) ══
const SportsCertificate = mongoose.model('sports_certificate', new mongoose.Schema({}, { strict:false, timestamps:true }));
function genCertRef() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i=0;i<6;i++) s += chars[Math.floor(Math.random()*chars.length)];
  return 'CERT-' + s;
}

// ══ نظام حجز الغرف الفندقية — وحدة مستقلة قابلة لإعادة الاستخدام لأي نشاط
// (رحلات، معسكرات...)، الوصول لإدارتها مقصور على admin فقط.
// دورة حجز واحدة = نشاط واحد (مرتبط بسجل من جدول "أسماء المشاركين")،
// وتحتها عدة فنادق، كل فندق له رابط تسجيل عام مستقل وغرف خاصة به ══
const BookingCycle = mongoose.model('room_booking_cycles', new mongoose.Schema({}, { strict:false, timestamps:true }));
function genBookingId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i=0;i<8;i++) s += chars[Math.floor(Math.random()*chars.length)];
  return s;
}
async function findBookingHotel(hotelId) {
  const cycle = await BookingCycle.findOne({ 'hotels.id': hotelId });
  if (!cycle) return null;
  const hotel = (cycle.hotels || []).find(h => h.id === hotelId);
  if (!hotel) return null;
  return { cycle, hotel };
}
// يجلب سجل الطالب من قائمة المشاركين، مع مراعاة إعداد الدورة (كل المشاركين، أو الحاضرين فقط)
function rbFindStudent(participantsDoc, cycle, uniId) {
  let list = participantsDoc?.students || [];
  if (cycle.verify_source === 'attended') list = list.filter(s => s.attended);
  return list.find(s => (s.id || '').trim() === uniId);
}

// ══ الدورات التدريبية — كتالوج دورات مقدَّمة من جهات خارجية (TAG.Global وغيرها)
// كل دورة لها حد أقصى للتسجيل (يحدّده admin يدوياً حسب الحصة الرسمية الواردة من
// الجهة المنظِّمة)، ويمكن للطالب التسجيل في أكثر من دورة (لا يُسمح بالتكرار في نفس الدورة) ══
const TrainingCourse = mongoose.model('training_courses', new mongoose.Schema({}, { strict:false, timestamps:true }));
function genCourseId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i=0;i<8;i++) s += chars[Math.floor(Math.random()*chars.length)];
  return s;
}

// ══ تعليمات النشاط: مُخزَّنة مباشرة داخل سجل "أسماء المشاركين" (participants) نفسه
// (حقل instructions[] + instructions_verify_source) — بلا معرّف/رابط مستقل خاص بها،
// فتُحذف تلقائياً مع حذف طلب النشاط ضمن آلية الحذف التتابعي الحالية دون أي كود إضافي،
// ويُعاد استخدام نفس participant_id المستخدم أصلاً لرابطَي التسجيل والتقييم ══

// ══ النظام المالي لرسوم الأنشطة (Admin فقط) — توثيق تحصيل نقدي/CliQ يدوي، وليس بوابة
// دفع فعلية. حالة الدفع/الاسترجاع تُخزَّن لكل طالب داخل نفس سجل "أسماء المشاركين"
// (student.payment_status/payment_amount/receipt_no/paid_by/...)، فتُحذف تلقائياً مع
// حذف طلب النشاط كباقي البيانات. سندات القبض توثَّق في مجموعة مستقلة PaymentReceipt
// لأنها قد تشمل عدة طلبة تحت رقم واحد (دفع شخص عن زميله)، وبرقم تسلسلي عام واحد
// عبر كل الأنشطة معاً (وليس لكل نشاط على حدة) عبر عدّاد ذرّي مستقل ══
const PaymentReceipt = mongoose.model('payment_receipts', new mongoose.Schema({}, { strict:false, timestamps:true }));
const Counter = mongoose.model('counters', new mongoose.Schema({ _id: String, seq: { type: Number, default: 0 } }));
async function nextReceiptNo() {
  const c = await Counter.findByIdAndUpdate('receipt_no', { $inc: { seq: 1 } }, { upsert: true, new: true });
  return c.seq;
}

// ══ اتصال MongoDB ══
mongoose.connect(MONGODB_URI)
  .then(async () => {
    console.log('✅ MongoDB متصل — dsa_unified');
    await initAdmin();
    SessionStore.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});
    SessionStore.collection.createIndex({ token: 1 }).catch(() => {});
    AuditLog.collection.createIndex({ at: 1 }, { expireAfterSeconds: 400 * 86400 }).catch(() => {});
    await migrateSingingMerge().catch(e => console.error('⚠️ migrateSingingMerge:', e.message));
  })
  .catch(err => console.error('❌ خطأ في الاتصال:', err));

// دمج نشاطَي «الغناء» و«العزف» في نشاط واحد «الغناء والعزف» (يُنفَّذ عند كل إقلاع، وهو آمن للتكرار)
const MERGED_ACT = 'الغناء والعزف';
const OLD_SING_ACT = /^\s*(الغناء|العزف)\s*$/;
async function migrateSingingMerge() {
  const q = { activity: { $regex: OLD_SING_ACT } };
  const a = await models['students'].updateMany(q, { $set: { activity: MERGED_ACT } });
  const b = await TalentVisit.updateMany(q, { $set: { activity: MERGED_ACT } });
  await TalentAttendCfg.deleteMany(q);   // يُنشأ مفتاح جديد للنشاط المدمج عند أول عرض للشاشة
  const c = await User.updateMany({ role: 'attendance_screen', department: { $regex: OLD_SING_ACT } }, { $set: { department: MERGED_ACT } });
  const n = (a.modifiedCount || 0) + (b.modifiedCount || 0) + (c.modifiedCount || 0);
  if (n) console.log(`✅ دمج الغناء والعزف: طلبة ${a.modifiedCount||0}، زيارات ${b.modifiedCount||0}، حسابات ${c.modifiedCount||0}`);
}

async function initAdmin() {
  const exists = await User.findOne({ username: 'admin' });
  if (!exists) {
    await User.create({
      username: 'admin',
      password: bcrypt.hashSync('admin123', 10),
      fullName: 'مدير النظام',
      role: 'admin'
    });
    console.log('✅ admin / admin123');
  }
}

app.use(express.json({ limit: '50mb' }));
// يُخدَّم قبل express.static ليُحقن بيانات Open Graph الخاصة بفعالية بعينها عند وجود ?id= في الرابط
// (المتصفح العادي يعرض نفس الصفحة تماماً؛ الفرق يظهر فقط لبرامج فيسبوك/واتساب عند قراءة الصفحة لبناء بطاقة المعاينة)
function escHtml(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
app.get('/events.html', async (req, res) => {
  const filePath = path.join(__dirname, 'public', 'events.html');
  try {
    let html = fs.readFileSync(filePath, 'utf8');
    const id = req.query.id;
    if (id) {
      const doc = await models['announcements'].findById(id).lean().catch(()=>null);
      if (doc) {
        const title = `${doc.title || 'فعالية'} — عمادة شؤون الطلبة`;
        const descParts = [];
        // علامة LRM (U+200E) تُجبر الأرقام/التاريخ على الظهور بترتيبها الصحيح داخل نص عربي (RTL)،
        // لأن دمج تاريخ مثل 2026-08-14 مباشرة بعد نص عربي يجعل بعض التطبيقات (كواتساب) تعرضه معكوساً
        const lrm = '\u200E';
        if (doc.date) descParts.push(`بتاريخ ${lrm}${doc.date}${lrm}`);
        if (doc.organizer) descParts.push(`الجهة المنظِّمة: ${doc.organizer}`);
        if (doc.location) descParts.push(`المكان: ${doc.location}`);
        const desc = (descParts.join(' — ') || 'فعالية طلابية في الجامعة الأردنية').slice(0, 200);
        const url = `https://ju-dsa.up.railway.app/events.html?id=${id}`;
        html = html
          .replace(/<title>[\s\S]*?<\/title>/, `<title>${escHtml(title)}</title>`)
          .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${escHtml(title)}">`)
          .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${escHtml(desc)}">`)
          .replace(/<meta property="og:url"[^>]*>/, `<meta property="og:url" content="${url}">`)
          .replace(/<meta name="twitter:title"[^>]*>/, `<meta name="twitter:title" content="${escHtml(title)}">`)
          .replace(/<meta name="twitter:description"[^>]*>/, `<meta name="twitter:description" content="${escHtml(desc)}">`);
      }
    }
    res.send(html);
  } catch(e) {
    res.sendFile(filePath);
  }
});

app.use(express.static(path.join(__dirname, 'public')));

// ══ Sessions ══ (ذاكرة سريعة + حفظ في قاعدة البيانات لتبقى بعد إعادة تشغيل الخادم، وتنتهي بعد ١٢ ساعة خمول)
const sessions = {};
const SESSION_HOURS = 12;
const SessionStore = mongoose.model('session_store', new mongoose.Schema({}, { strict:false }), 'sessions_store');
const AuditLog = mongoose.model('audit_log', new mongoose.Schema({}, { strict:false }), 'audit_log');
async function getSession(token) {
  if (!token) return null;
  let u = sessions[token];
  if (!u) {
    const d = await SessionStore.findOne({ token }).lean();
    if (!d || !d.expiresAt || new Date(d.expiresAt) < new Date()) return null;
    u = sessions[token] = { ...d.user, _touched: Date.now() };
  }
  if (!u._touched || Date.now() - u._touched > 10 * 60 * 1000) {   // تمديد الجلسة (خمول لا مطلق) كل ١٠ دقائق كحدّ أقصى
    u._touched = Date.now();
    SessionStore.updateOne({ token }, { $set: { expiresAt: new Date(Date.now() + SESSION_HOURS * 3600 * 1000) } }).catch(() => {});
  }
  return u;
}
const auditLog = (user, action, extra = {}) => AuditLog.create({ at: new Date(), user: user || '', action, ...extra }).catch(() => {});

// سجل العمليات: كل طلب تعديل (POST/PUT/DELETE) ناجح من مستخدم مسجَّل — بلا محتوى الطلب (لا كلمات مرور ولا بيانات شخصية)
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'OPTIONS' || req.path.startsWith('/public/') || req.path === '/login' || req.path === '/logout') return next();
  res.on('finish', () => {
    if (res.statusCode < 400 && req.user) auditLog(req.user.username, req.method + ' ' + req.originalUrl.split('?')[0], { role: req.user.role, ip: req.ip, status: res.statusCode });
  });
  next();
});

// تحديد محاولات الدخول الفاشلة: ٥ محاولات لكل (عنوان + اسم مستخدم) أو ٣٠ لكل عنوان خلال ١٥ دقيقة ← حجب مؤقت
const loginFails = {};
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
function loginBlocked(keys) {
  const now = Date.now();
  return keys.some(([k, max]) => { const a = (loginFails[k] || []).filter(t => now - t < LOGIN_WINDOW_MS); loginFails[k] = a; return a.length >= max; });
}
function loginFailed(keys) { keys.forEach(([k]) => { (loginFails[k] = loginFails[k] || []).push(Date.now()); }); }

// ══ تقديم عام لطلب إقامة نشاط (بدون تسجيل دخول) — كابتشا + حد للطلبات ══
const publicCaptchas = {};   // token -> { answer, expires }
const publicRateLog  = {};   // ip -> [timestamps]
const PUBLIC_RATE_LIMIT = 3;           // عدد الطلبات
const PUBLIC_RATE_WINDOW_MS = 60*60*1000; // خلال ساعة واحدة
// ملاحظة: حدّ المعدّل (checkPublicRateLimit) مُعرَّف أدناه لكنه غير مُفعَّل حالياً على
// /api/public/activity-requests ولا /api/public/participants/:id/register بناءً على طلب صريح
// (لا حاجة لتقييد زمني حالياً على أي من البوابتين). الكابتشا وحدها هي الحماية الفعّالة الآن.
// إن احتجتم إعادة تفعيله مستقبلاً: أعيدوا استدعاء checkPublicRateLimit(ip) في بداية كل مسار.

function checkPublicRateLimit(ip) {
  const now = Date.now();
  const log = (publicRateLog[ip] || []).filter(t => now - t < PUBLIC_RATE_WINDOW_MS);
  publicRateLog[ip] = log;
  if (log.length >= PUBLIC_RATE_LIMIT) return false;
  log.push(now);
  return true;
}

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const keys = [['u|' + req.ip + '|' + String(username || '').toLowerCase(), 5], ['ip|' + req.ip, 30]];
    if (loginBlocked(keys)) return res.status(429).json({ error: 'تم تجاوز عدد محاولات الدخول المسموحة، يرجى المحاولة بعد ١٥ دقيقة' });
    const user = await User.findOne({ username: String(username || '') });
    if (!user || !bcrypt.compareSync(String(password || ''), user.password)) {
      loginFailed(keys); auditLog(String(username || '').slice(0, 60), 'فشل تسجيل الدخول', { ip: req.ip });
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    const u = { id: user._id, username: user.username, fullName: user.fullName, role: user.role, department: user.department||'' };
    sessions[token] = { ...u, _touched: Date.now() };
    await SessionStore.create({ token, user: { ...u, id: String(u.id) }, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600 * 1000) });
    auditLog(user.username, 'تسجيل دخول', { role: user.role, ip: req.ip });
    res.json({ token, user: u });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/logout', (req, res) => {
  const tk = (req.headers.authorization||'').replace('Bearer ','');
  delete sessions[tk];
  SessionStore.deleteOne({ token: tk }).catch(() => {});
  res.json({ ok: true });
});

// ══ سؤال حسابي بسيط لمنع الإسبام (بدون تسجيل دخول) ══
app.get('/api/public/captcha', (req, res) => {
  const a = Math.floor(Math.random()*8)+1, b = Math.floor(Math.random()*8)+1;
  const token = Math.random().toString(36).substr(2) + Date.now().toString(36);
  publicCaptchas[token] = { answer: a+b, expires: Date.now() + 10*60*1000 };
  res.json({ token, question: `${a} + ${b}` });
});

// ══ تقديم طلب إقامة نشاط علناً بدون تسجيل دخول ══
app.post('/api/public/activity-requests', async (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';

    const { captcha_token, captcha_answer } = req.body;
    const cap = publicCaptchas[captcha_token];
    if (!cap || Date.now() > cap.expires || Number(captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[captcha_token];

    const data = { ...req.body };
    delete data.captcha_token; delete data.captcha_answer;
    if (!data.title) return res.status(400).json({ error: 'يرجى ملء عنوان الفعالية' });

    data.ref_code = genRefCode();
    data.status = 'pending';
    data.submitted_via = 'public_link';
    data.submitted_ip = ip;

    const doc = await models['activity_requests'].create(data);
    res.json({ id: doc._id, ref_code: doc.ref_code, message: 'تم استلام طلبك بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ بند مؤقت: التفوق الفني — تقديم عام بدون تسجيل دخول ══
// يتحقق من: فتح الرابط (حسب تاريخ إغلاق يحدده admin)، الكابتشا، الحقول الإلزامية، عدم تكرار رقم الهاتف
app.get('/api/public/talent-excellence/status', async (req, res) => {
  try {
    const s = await TalentSettings.findOne({ key: 'talent_excellence' }).lean();
    const closeDate = s?.close_date || null;
    const todayStr = new Date().toISOString().slice(0,10);
    const open = !closeDate || closeDate >= todayStr;
    res.json({ open, close_date: closeDate });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/talent-excellence', async (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';

    const { captcha_token, captcha_answer } = req.body;
    const cap = publicCaptchas[captcha_token];
    if (!cap || Date.now() > cap.expires || Number(captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[captcha_token];

    const s = await TalentSettings.findOne({ key: 'talent_excellence' }).lean();
    const closeDate = s?.close_date || null;
    const todayStr = new Date().toISOString().slice(0,10);
    if (closeDate && closeDate < todayStr)
      return res.status(400).json({ error: 'عذراً، انتهت مدة استقبال طلبات التفوق الفني' });

    const data = { ...req.body };
    delete data.captcha_token; delete data.captcha_answer;

    const fullName = (data.full_name || '').trim();
    const phone = (data.phone || '').trim();
    if (!fullName || !phone) return res.status(400).json({ error: 'يرجى إدخال الاسم الكامل ورقم الهاتف' });
    if (!/^07\d{8}$/.test(phone)) return res.status(400).json({ error: 'صيغة رقم الهاتف غير صحيحة (يجب أن يبدأ بـ 07 ويتكون من 10 خانات)' });
    if (data.phone_alt && !/^07\d{8}$/.test(String(data.phone_alt).trim()))
      return res.status(400).json({ error: 'صيغة رقم الهاتف البديل غير صحيحة' });
    if (!Array.isArray(data.activity_types) || !data.activity_types.length)
      return res.status(400).json({ error: 'يرجى اختيار نوع نشاط واحد على الأقل' });
    if (!data.photo || !String(data.photo).startsWith('data:image/'))
      return res.status(400).json({ error: 'يرجى إرفاق الصورة الشخصية (إلزامية)' });
    if (!data.agree) return res.status(400).json({ error: 'يرجى الموافقة على إقرار صحة البيانات' });

    const dup = await TalentApp.findOne({ $or: [{ phone }, ...(data.phone_alt ? [{ phone: data.phone_alt }] : [])] }).lean();
    if (dup) return res.status(400).json({ error: 'يوجد طلب مسبق بنفس رقم الهاتف — لا يُسمح بالتقديم أكثر من مرة' });

    data.ref_code = genTalentRef();
    data.status = 'pending';
    data.certs_received = false;
    data.submitted_ip = ip;

    const doc = await TalentApp.create(data);
    res.json({ id: doc._id, ref_code: doc.ref_code, message: 'تم استلام طلبك بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ بند مؤقت: التفوق الرياضي — تقديم عام بدون تسجيل دخول ══
app.get('/api/public/sports-excellence/status', async (req, res) => {
  try {
    const s = await SportsSettings.findOne({ key: 'sports_excellence' }).lean();
    const closeDate = s?.close_date || null;
    const todayStr = new Date().toISOString().slice(0,10);
    const open = !closeDate || closeDate >= todayStr;
    const activeGames = Array.isArray(s?.active_games) && s.active_games.length ? s.active_games : SPORTS_GAME_TYPES;
    res.json({ open, close_date: closeDate, active_games: activeGames });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/sports-excellence', async (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';

    const { captcha_token, captcha_answer } = req.body;
    const cap = publicCaptchas[captcha_token];
    if (!cap || Date.now() > cap.expires || Number(captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[captcha_token];

    const s = await SportsSettings.findOne({ key: 'sports_excellence' }).lean();
    const closeDate = s?.close_date || null;
    const todayStr = new Date().toISOString().slice(0,10);
    if (closeDate && closeDate < todayStr)
      return res.status(400).json({ error: 'عذراً، انتهت مدة استقبال طلبات التفوق الرياضي' });

    const data = { ...req.body };
    delete data.captcha_token; delete data.captcha_answer;

    const fullName = (data.full_name || '').trim();
    const phone = (data.phone || '').trim();
    const gender = (data.gender || '').trim();
    const seatNumber = (data.seat_number || '').trim();
    if (!fullName || !phone) return res.status(400).json({ error: 'يرجى إدخال الاسم الكامل ورقم الهاتف' });
    if (!['ذكر','أنثى'].includes(gender)) return res.status(400).json({ error: 'يرجى اختيار الجنس' });
    if (!seatNumber) return res.status(400).json({ error: 'يرجى إدخال رقم الجلوس' });
    if (!/^07\d{8}$/.test(phone)) return res.status(400).json({ error: 'صيغة رقم الهاتف غير صحيحة (يجب أن يبدأ بـ 07 ويتكون من 10 خانات)' });
    if (data.phone_alt && !/^07\d{8}$/.test(String(data.phone_alt).trim()))
      return res.status(400).json({ error: 'صيغة رقم الهاتف البديل غير صحيحة' });
    if (!Array.isArray(data.game_types) || data.game_types.length !== 1 || !SPORTS_GAME_TYPES.includes(data.game_types[0]))
      return res.status(400).json({ error: 'يرجى اختيار نوع لعبة واحدة فقط' });
    const activeGamesCheck = Array.isArray(s?.active_games) && s.active_games.length ? s.active_games : SPORTS_GAME_TYPES;
    if (!activeGamesCheck.includes(data.game_types[0]))
      return res.status(400).json({ error: 'عذراً، لعبة ' + data.game_types[0] + ' غير متاحة للتقديم حالياً' });
    if (!data.nomination_type || !(data.nomination_type in SPORTS_NOMINATION_NUM_BY_LABEL))
      return res.status(400).json({ error: 'يرجى اختيار نوع نموذج التفوق الرياضي' });

    // الرقم المرجعي لشهادة النموذج — إلزامي: يجب أن يكون صحيحاً وغير مُستخدَم سابقاً ومطابقاً لرقم النموذج المُختار.
    // العلامة (من 20) تُحتسَب بالكامل من بيانات الشهادة نفسها (رقم النموذج + المركز المُسجَّل فيها إن وُجد)
    const certRefCode = (data.cert_ref_code || '').trim().toUpperCase();
    if (!certRefCode) return res.status(400).json({ error: 'يرجى إدخال الرقم المرجعي لشهادة النموذج — ربط الشهادة إلزامي لتقديم الطلب' });
    const certDoc = await SportsCertificate.findOne({ ref_code: certRefCode }).lean();
    if (!certDoc) return res.status(400).json({ error: 'الرقم المرجعي لشهادة النموذج غير صحيح' });
    if (certDoc.used) return res.status(400).json({ error: 'هذا الرقم المرجعي مُستخدَم مسبقاً في طلب آخر' });
    const expectedNum = SPORTS_NOMINATION_NUM_BY_LABEL[data.nomination_type];
    if (certDoc.model_number !== expectedNum)
      return res.status(400).json({ error: `الرقم المرجعي المُدخَل يخص نموذج رقم (${certDoc.model_number})، وهذا لا يطابق نوع النموذج المُختار أعلاه` });

    // شرط: يجب أن يكون تاريخ الإنجاز المذكور في الشهادة ضمن آخر 3 سنوات من تاريخ تقديم الطلب
    const yearMatch = String(certDoc.year || '').match(/\d{4}/);
    if (!yearMatch) return res.status(400).json({ error: 'تعذّر التحقق من سنة الإنجاز في الشهادة المرتبطة، يرجى مراجعة العمادة' });
    const certYear = parseInt(yearMatch[0]);
    const nowYear = new Date().getFullYear();
    if (nowYear - certYear > 3)
      return res.status(400).json({ error: `عذراً، يُشترط أن يكون الإنجاز المذكور في الشهادة خلال آخر 3 سنوات من تاريخ تقديم الطلب — سنة الإنجاز المسجَّلة (${certYear}) تتجاوز هذه المدة` });

    const nomScore = computeSportsNominationScore(certDoc.model_number, certDoc.rank);
    if (nomScore == null) return res.status(400).json({ error: 'تعذّر احتساب علامة نوع النموذج من بيانات الشهادة المرتبطة، يرجى مراجعة العمادة' });

    if (!data.photo || !String(data.photo).startsWith('data:image/'))
      return res.status(400).json({ error: 'يرجى إرفاق الصورة الشخصية (إلزامية)' });
    if (!data.agree) return res.status(400).json({ error: 'يرجى الموافقة على إقرار صحة البيانات' });

    const dup = await SportsApp.findOne({ $or: [{ phone }, ...(data.phone_alt ? [{ phone: data.phone_alt }] : [])] }).lean();
    if (dup) return res.status(400).json({ error: 'يوجد طلب مسبق بنفس رقم الهاتف — لا يُسمح بالتقديم أكثر من مرة' });

    data.ref_code = genSportsRef();
    data.status = 'pending';
    data.nomination_score = nomScore;
    data.submitted_ip = ip;
    if (certRefCode) data.cert_ref_code = certRefCode;

    const doc = await SportsApp.create(data);
    if (certDoc) {
      await SportsCertificate.findByIdAndUpdate(certDoc._id, { used: true, used_in_application_ref: doc.ref_code, used_at: new Date() });
    }
    res.json({ id: doc._id, ref_code: doc.ref_code, message: 'تم استلام طلبك بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ تعديل طلب التفوق الرياضي من قِبل الطالب نفسه (بدون تسجيل دخول) —
// يُسمح بالتعديل ما دام الطلب "قيد المراجعة" فقط (لم تبدأ لجنة الاختبار بوضع علاماتها بعد) ══
app.post('/api/public/sports-excellence/lookup', async (req, res) => {
  try {
    const refCode = String(req.body.ref_code || '').trim().toUpperCase();
    const phone = String(req.body.phone || '').trim();
    if (!refCode || !phone) return res.status(400).json({ error: 'يرجى إدخال الرقم المرجعي ورقم الهاتف' });

    const doc = await SportsApp.findOne({ ref_code: refCode }).lean();
    if (!doc || (doc.phone !== phone && doc.phone_alt !== phone))
      return res.status(400).json({ error: 'الرقم المرجعي أو رقم الهاتف غير صحيح' });
    if (doc.status !== 'pending')
      return res.status(400).json({ error: 'لا يمكن تعديل هذا الطلب لأن التقييم قد بدأ بالفعل أو صدر قرار بشأنه — يرجى مراجعة عمادة شؤون الطلبة' });

    res.json({ ...doc, id: String(doc._id), _id: String(doc._id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/public/sports-excellence/edit', async (req, res) => {
  try {
    const authRef = String(req.body._auth_ref || '').trim().toUpperCase();
    const authPhone = String(req.body._auth_phone || '').trim();
    if (!authRef || !authPhone) return res.status(400).json({ error: 'انتهت صلاحية جلسة التعديل، يرجى إعادة فتح الطلب من جديد' });

    const existing = await SportsApp.findOne({ ref_code: authRef }).lean();
    if (!existing || (existing.phone !== authPhone && existing.phone_alt !== authPhone))
      return res.status(400).json({ error: 'انتهت صلاحية جلسة التعديل، يرجى إعادة فتح الطلب من جديد' });
    if (existing.status !== 'pending')
      return res.status(400).json({ error: 'لا يمكن تعديل هذا الطلب لأن التقييم قد بدأ بالفعل أو صدر قرار بشأنه' });

    const data = { ...req.body };
    delete data._auth_ref; delete data._auth_phone;

    const fullName = (data.full_name || '').trim();
    const phone = (data.phone || '').trim();
    const gender = (data.gender || '').trim();
    const seatNumber = (data.seat_number || '').trim();
    if (!fullName || !phone) return res.status(400).json({ error: 'يرجى إدخال الاسم الكامل ورقم الهاتف' });
    if (!['ذكر','أنثى'].includes(gender)) return res.status(400).json({ error: 'يرجى اختيار الجنس' });
    if (!seatNumber) return res.status(400).json({ error: 'يرجى إدخال رقم الجلوس' });
    if (!/^07\d{8}$/.test(phone)) return res.status(400).json({ error: 'صيغة رقم الهاتف غير صحيحة (يجب أن يبدأ بـ 07 ويتكون من 10 خانات)' });
    if (data.phone_alt && !/^07\d{8}$/.test(String(data.phone_alt).trim()))
      return res.status(400).json({ error: 'صيغة رقم الهاتف البديل غير صحيحة' });
    if (!Array.isArray(data.game_types) || data.game_types.length !== 1 || !SPORTS_GAME_TYPES.includes(data.game_types[0]))
      return res.status(400).json({ error: 'يرجى اختيار نوع لعبة واحدة فقط' });

    const s = await SportsSettings.findOne({ key: 'sports_excellence' }).lean();
    const activeGamesCheck = Array.isArray(s?.active_games) && s.active_games.length ? s.active_games : SPORTS_GAME_TYPES;
    if (!activeGamesCheck.includes(data.game_types[0]))
      return res.status(400).json({ error: 'عذراً، لعبة ' + data.game_types[0] + ' غير متاحة للتقديم حالياً' });
    if (!data.nomination_type || !(data.nomination_type in SPORTS_NOMINATION_NUM_BY_LABEL))
      return res.status(400).json({ error: 'يرجى اختيار نوع نموذج التفوق الرياضي' });

    const certRefCode = (data.cert_ref_code || '').trim().toUpperCase();
    if (!certRefCode) return res.status(400).json({ error: 'يرجى إدخال الرقم المرجعي لشهادة النموذج — ربط الشهادة إلزامي' });
    const certDoc = await SportsCertificate.findOne({ ref_code: certRefCode }).lean();
    if (!certDoc) return res.status(400).json({ error: 'الرقم المرجعي لشهادة النموذج غير صحيح' });
    const oldCertRef = (existing.cert_ref_code || '').trim().toUpperCase();
    const certChanged = certRefCode !== oldCertRef;
    if (certChanged && certDoc.used) return res.status(400).json({ error: 'هذا الرقم المرجعي مُستخدَم مسبقاً في طلب آخر' });
    const expectedNum = SPORTS_NOMINATION_NUM_BY_LABEL[data.nomination_type];
    if (certDoc.model_number !== expectedNum)
      return res.status(400).json({ error: `الرقم المرجعي المُدخَل يخص نموذج رقم (${certDoc.model_number})، وهذا لا يطابق نوع النموذج المُختار أعلاه` });

    const yearMatch = String(certDoc.year || '').match(/\d{4}/);
    if (!yearMatch) return res.status(400).json({ error: 'تعذّر التحقق من سنة الإنجاز في الشهادة المرتبطة، يرجى مراجعة العمادة' });
    const certYear = parseInt(yearMatch[0]);
    const nowYear = new Date().getFullYear();
    if (nowYear - certYear > 3)
      return res.status(400).json({ error: `عذراً، يُشترط أن يكون الإنجاز المذكور في الشهادة خلال آخر 3 سنوات من تاريخ تقديم الطلب — سنة الإنجاز المسجَّلة (${certYear}) تتجاوز هذه المدة` });

    const nomScore = computeSportsNominationScore(certDoc.model_number, certDoc.rank);
    if (nomScore == null) return res.status(400).json({ error: 'تعذّر احتساب علامة نوع النموذج من بيانات الشهادة المرتبطة، يرجى مراجعة العمادة' });

    if (data.photo && !String(data.photo).startsWith('data:image/'))
      return res.status(400).json({ error: 'صيغة الصورة غير صحيحة' });
    if (!data.photo) data.photo = existing.photo; // إبقاء الصورة القديمة إن لم تُرفَع صورة جديدة
    if (!data.photo) return res.status(400).json({ error: 'يرجى إرفاق الصورة الشخصية (إلزامية)' });
    if (!data.agree) return res.status(400).json({ error: 'يرجى الموافقة على إقرار صحة البيانات' });

    const dup = await SportsApp.findOne({
      _id: { $ne: existing._id },
      $or: [{ phone }, ...(data.phone_alt ? [{ phone: data.phone_alt }] : [])]
    }).lean();
    if (dup) return res.status(400).json({ error: 'يوجد طلب آخر مسجَّل بنفس رقم الهاتف' });

    data.nomination_score = nomScore;
    data.cert_ref_code = certRefCode;
    delete data.ref_code; delete data.status; delete data.submitted_ip; // حقول لا يجوز للطالب تعديلها مباشرة

    await SportsApp.findByIdAndUpdate(existing._id, data);

    if (certChanged) {
      if (oldCertRef) {
        await SportsCertificate.findOneAndUpdate({ ref_code: oldCertRef }, { used: false, used_in_application_ref: null, used_at: null });
      }
      await SportsCertificate.findByIdAndUpdate(certDoc._id, { used: true, used_in_application_ref: existing.ref_code, used_at: new Date() });
    }

    res.json({ ref_code: existing.ref_code, message: 'تم حفظ التعديلات بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ نماذج شهادات التفوق الرياضي — تعبئة وطباعة عامة بدون تسجيل دخول (بحماية كابتشا)، قبل تقديم الطلب الرئيسي ══
app.post('/api/public/sports-certificate', async (req, res) => {
  try {
    const { captcha_token, captcha_answer } = req.body;
    const cap = publicCaptchas[captcha_token];
    if (!cap || Date.now() > cap.expires || Number(captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[captcha_token];

    const data = { ...req.body };
    delete data.captcha_token; delete data.captcha_answer;

    const modelNumber = Number(data.model_number);
    const modelLabel = SPORTS_NOMINATION_LABELS[modelNumber];
    if (!modelLabel) return res.status(400).json({ error: 'يرجى اختيار رقم نموذج صحيح (من 1 إلى 8)' });
    const playerName = (data.player_name || '').trim();
    if (!playerName) return res.status(400).json({ error: 'يرجى إدخال الاسم' });
    if (!['ذكر','أنثى'].includes(data.gender)) return res.status(400).json({ error: 'يرجى اختيار الجنس' });
    if (!data.game || !SPORTS_GAME_TYPES.includes(data.game)) return res.status(400).json({ error: 'يرجى اختيار اللعبة' });
    const certSettings = await SportsSettings.findOne({ key: 'sports_excellence' }).lean();
    const activeGamesCert = Array.isArray(certSettings?.active_games) && certSettings.active_games.length ? certSettings.active_games : SPORTS_GAME_TYPES;
    if (!activeGamesCert.includes(data.game))
      return res.status(400).json({ error: 'عذراً، لعبة ' + data.game + ' غير متاحة حالياً' });
    if (!(data.signer1 || '').trim() || !(data.signer2 || '').trim())
      return res.status(400).json({ error: 'يرجى إدخال اسم الجهتين الموقّعتين' });

    data.model_number = modelNumber;
    data.model_label = modelLabel;
    data.ref_code = genCertRef();
    data.used = false;

    const doc = await SportsCertificate.create(data);
    res.json({ id: doc._id, ref_code: doc.ref_code, message: 'تم حفظ نموذج الشهادة بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ نظام حجز الغرف الفندقية — تسجيل عام بدون تسجيل دخول (بحسب الرقم الجامعي) ══
app.get('/api/public/room-booking/:hotelId/status', async (req, res) => {
  try {
    const found = await findBookingHotel(req.params.hotelId);
    if (!found) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const { cycle, hotel } = found;
    const todayStr = new Date().toISOString().slice(0,10);
    const open = !hotel.close_date || hotel.close_date >= todayStr;
    res.json({ open, close_date: hotel.close_date || null, hotel_name: hotel.name, activity_name: cycle.activity_name });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/room-booking/:hotelId/verify', async (req, res) => {
  try {
    const found = await findBookingHotel(req.params.hotelId);
    if (!found) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const uniId = (req.body.uni_id || '').trim();
    if (!uniId) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const participantsDoc = await models['participants'].findById(found.cycle.activity_id).lean();
    const student = rbFindStudent(participantsDoc, found.cycle, uniId);
    if (!student) return res.status(404).json({ error: found.cycle.verify_source === 'attended' ? 'رقمك الجامعي غير مسجَّل ضمن الحاضرين فعلياً لهذا النشاط' : 'رقمك الجامعي غير مسجَّل ضمن قائمة المشاركين في هذا النشاط' });
    if (!student.gender) return res.status(400).json({ error: 'بيانات الجنس غير مكتملة في سجلك ضمن قائمة المشاركين، يرجى مراجعة الإدارة' });
    res.json({ name: student.name, gender: student.gender, nationality: student.nationality || '', phone: student.phone || '' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/public/room-booking/:hotelId/rooms', async (req, res) => {
  try {
    const found = await findBookingHotel(req.params.hotelId);
    if (!found) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const { cycle, hotel } = found;
    const uniId = (req.query.uni_id || '').trim();
    if (!uniId) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const participantsDoc = await models['participants'].findById(cycle.activity_id).lean();
    const student = rbFindStudent(participantsDoc, cycle, uniId);
    if (!student) return res.status(404).json({ error: cycle.verify_source === 'attended' ? 'رقمك الجامعي غير مسجَّل ضمن الحاضرين فعلياً لهذا النشاط' : 'رقمك الجامعي غير مسجَّل ضمن قائمة المشاركين في هذا النشاط' });
    const rooms = (hotel.rooms || []).filter(r => r.gender === student.gender).map(r => ({
      id: r.id, type: r.type, capacity: r.capacity, occupants: r.occupants || [],
      mine: (r.occupants || []).some(o => o.uni_id === uniId),
    }));
    res.json({ rooms, my_gender: student.gender, my_name: student.name });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/room-booking/:hotelId/join', async (req, res) => {
  try {
    const found = await findBookingHotel(req.params.hotelId);
    if (!found) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const { cycle, hotel } = found;
    const todayStr = new Date().toISOString().slice(0,10);
    if (hotel.close_date && hotel.close_date < todayStr) return res.status(403).json({ error: 'عذراً، انتهت مهلة التسجيل لهذا الفندق' });
    const uniId = (req.body.uni_id || '').trim();
    const roomId = req.body.room_id;
    if (!uniId || !roomId) return res.status(400).json({ error: 'بيانات ناقصة' });
    const participantsDoc = await models['participants'].findById(cycle.activity_id).lean();
    const student = rbFindStudent(participantsDoc, cycle, uniId);
    if (!student) return res.status(404).json({ error: cycle.verify_source === 'attended' ? 'رقمك الجامعي غير مسجَّل ضمن الحاضرين فعلياً لهذا النشاط' : 'رقمك الجامعي غير مسجَّل ضمن قائمة المشاركين في هذا النشاط' });
    const targetRoom = (hotel.rooms || []).find(r => r.id === roomId);
    if (!targetRoom) return res.status(404).json({ error: 'الغرفة غير موجودة' });
    if (targetRoom.gender !== student.gender) return res.status(403).json({ error: 'هذه الغرفة غير مخصَّصة لجنسك' });
    const alreadyInTarget = (targetRoom.occupants || []).some(o => o.uni_id === uniId);
    if (!alreadyInTarget && (targetRoom.occupants || []).length >= targetRoom.capacity)
      return res.status(400).json({ error: 'هذه الغرفة ممتلئة بالكامل' });
    // إزالته من أي غرفة أخرى ضمن نفس الفندق أولاً (لدعم تبديل الغرفة)
    hotel.rooms.forEach(r => { r.occupants = (r.occupants || []).filter(o => o.uni_id !== uniId); });
    targetRoom.occupants = targetRoom.occupants || [];
    targetRoom.occupants.push({ uni_id: uniId, name: student.name, nationality: student.nationality || '', phone: student.phone || '', joined_at: new Date() });
    cycle.markModified('hotels');
    await cycle.save();
    res.json({ message: 'تم الانضمام للغرفة بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ الدورات التدريبية — تسجيل عام بدون تسجيل دخول ══
app.get('/api/public/training-courses', async (req, res) => {
  try {
    const docs = await TrainingCourse.find().sort({ createdAt: -1 }).lean();
    const todayStr = new Date().toISOString().slice(0,10);
    const list = docs.map(d => {
      const regs = d.registrants || [];
      const open = (!d.close_date || d.close_date >= todayStr) && regs.length < (d.cap || 0);
      return {
        id: String(d._id), name: d.name, organizer: d.organizer, hours: d.hours,
        quota_note: d.quota_note, description: d.description || '',
        seats_left: Math.max(0, (d.cap||0) - regs.length), cap: d.cap || 0, open,
      };
    }).filter(c => c.open); // إخفاء الدورات المكتملة/المغلقة تماماً من صفحة الاستعلام العامة
    res.json(list);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/training-courses/:id/register', async (req, res) => {
  try {
    const doc = await TrainingCourse.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'الدورة غير موجودة' });
    const todayStr = new Date().toISOString().slice(0,10);
    if (doc.close_date && doc.close_date < todayStr) return res.status(403).json({ error: 'انتهت مهلة التسجيل لهذه الدورة' });
    const regs = doc.registrants || [];
    if (regs.length >= (doc.cap || 0)) return res.status(400).json({ error: 'اكتمل العدد المسموح به لهذه الدورة' });

    const uniId = (req.body.id || '').trim();
    const name = (req.body.name || '').trim();
    if (!uniId || !name) return res.status(400).json({ error: 'يرجى إدخال الاسم والرقم الجامعي' });
    if (regs.some(s => (s.id||'').trim() === uniId)) return res.status(400).json({ error: 'أنت مسجَّل بالفعل في هذه الدورة' });

    regs.push({
      name, id: uniId,
      gender: req.body.gender||'', nationality: req.body.nationality||'',
      college: req.body.college||'', major: req.body.major||'', year: req.body.year||'',
      phone: req.body.phone||'', email: req.body.email||'',
      selected: false, registered_at: new Date(),
    });
    doc.registrants = regs;
    doc.markModified('registrants');
    await doc.save();
    res.json({ message: 'تم تسجيلك في الدورة بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ تعليمات النشاط — عرض عام بدون تسجيل دخول (تحقّق بالرقم الجامعي، بلا كتابة)
// المعرِّف :id هنا هو نفسه معرِّف سجل "أسماء المشاركين" (participant_id) المستخدم
// أصلاً لرابطَي التسجيل والتقييم — بلا أي معرّف/جدول مستقل ══
function instrFindStudent(participantsDoc, uniId) {
  let list = participantsDoc?.students || [];
  if (participantsDoc?.instructions_verify_source === 'attended') list = list.filter(s => s.attended);
  return list.find(s => (s.id || '').trim() === uniId);
}

app.get('/api/public/instructions/:id/status', async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'الرابط غير صحيح' });
    res.json({ activity_name: doc.activity });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/instructions/:id/verify', async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const uniId = (req.body.id || '').trim();
    if (!uniId) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const student = instrFindStudent(doc, uniId);
    if (!student) return res.status(404).json({ error: doc.instructions_verify_source === 'attended' ? 'رقمك الجامعي غير مسجَّل ضمن الحاضرين فعلياً لهذا النشاط' : 'رقمك الجامعي غير مسجَّل ضمن قائمة المشاركين في هذا النشاط' });
    const posts = (doc.instructions || []).slice().sort((a,b) => new Date(b.posted_at) - new Date(a.posted_at));
    res.json({ name: student.name, activity_name: doc.activity, posts });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ رابط عام لتسجيل الطلبة المشاركين في نشاط (بدون تسجيل دخول) ══
// يعرض فقط بيانات النشاط الأساسية (بدون قائمة الطلبة) للتحقق من صحة الرابط
// ══ قائمة عامة بالإعلانات/الفعاليات (سابقة وقادمة) — بحقول آمنة فقط، بلا بيانات شخصية ══
app.get('/api/public/events', async (req, res) => {
  try {
    const docs = await models['announcements'].find({}).sort({ date: -1 }).lean();
    const reqIds = docs.map(d => d.request_id).filter(Boolean);
    const parts = reqIds.length ? await models['participants'].find({ request_id: { $in: reqIds } }).lean() : [];
    const evals = reqIds.length ? await models['activity_evaluations'].find({ request_id: { $in: reqIds } }).lean() : [];
    const partByReq = {};
    parts.forEach(p => { partByReq[p.request_id] = String(p._id); });
    const evalByReq = {};
    evals.forEach(e => { evalByReq[e.request_id] = String(e._id); });
    res.json(docs.map(d => ({
      id: String(d._id), title: d.title || '', type: d.type || '', date: d.date || '', time: d.time || '',
      location: d.location || '', organizer: d.organizer || '', description: d.description || '', goals: d.goals || '',
      participant_id: d.request_id ? (partByReq[d.request_id] || null) : null,
      eval_id: d.request_id ? (evalByReq[d.request_id] || null) : null
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ رمز QR متجدِّد تلقائياً (لحصر تسجيل الطلبة على مَن يمسح الشاشة المعروضة فعلياً داخل القاعة،
// ومنع التسجيل عبر رابط يُعاد إرساله لاحقاً على واتساب مثلاً) — نفس فكرة رموز TOTP: سرّ خاص
// بكل كشف مشاركين + نافذة زمنية قصيرة، فيصبح الرمز المعروض على الشاشة غير صالح خلال ثوانٍ ══
const QR_WINDOW_SECONDS = 15;
function qrTokenFor(secret, bucket) {
  return crypto.createHmac('sha256', secret).update(String(bucket)).digest('hex').slice(0, 8);
}
function qrCurrentBucket(win = QR_WINDOW_SECONDS) { return Math.floor(Date.now() / 1000 / win); }

// توليد/جلب رمز QR الحالي لكشف مشاركين معيّن — لعرضه مباشرة على شاشة/بروجكتور داخل القاعة (admin/editor فقط)
app.get('/api/participants/:id/qr-token', auth(['admin','editor','coordinator','manager']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'غير موجود' });
    let secret = doc.get('qr_secret');
    if (!secret) {
      // updateOne صريح (المخطط strict:false فلا يُحفَظ الحقل الجديد بمجرد إسناده للمستند)، مع شرط عدم الوجود لتفادي سباق فتح شاشتين
      await models['participants'].updateOne({ _id: doc._id, qr_secret: { $exists: false } }, { $set: { qr_secret: crypto.randomBytes(16).toString('hex') } });
      const fresh = await models['participants'].findById(doc._id).lean();
      secret = fresh && fresh.qr_secret;
      if (!secret) return res.status(500).json({ error: 'تعذّر إنشاء مفتاح الرمز' });
    }
    const bucket = qrCurrentBucket();
    const token = qrTokenFor(secret, bucket);
    const ttl = QR_WINDOW_SECONDS - (Math.floor(Date.now() / 1000) % QR_WINDOW_SECONDS);
    res.json({ token, ttl, window: QR_WINDOW_SECONDS });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تذكرة تسجيل قصيرة العمر: تُصدَر مرة واحدة لحظة فتح الصفحة بعد التحقق من رمز QR الحي، وتبقى صالحة ١٠ دقائق
// ليتسع الوقت لتعبئة النموذج دون أن يُرفَض الطالب الجاد، بينما رمز QR نفسه ينتهي خلال ثوانٍ فلا يفيد إعادة إرساله
const QR_TICKET_MINUTES = 10;
function qrSignTicket(secret, partId, exp) {
  return crypto.createHmac('sha256', secret).update('ticket:' + partId + ':' + exp).digest('hex').slice(0, 24);
}
app.post('/api/public/participants/:id/qr-ticket', async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc || !doc.require_live_qr) return res.status(400).json({ error: 'غير مطلوب لهذا النشاط' });
    if (!doc.qr_secret) return res.status(403).json({ error: 'لم تُفتح شاشة QR المباشرة لهذا النشاط بعد — يرجى مسح الرمز المعروض على الشاشة داخل القاعة' });
    const sent = String(req.body.t || '').trim();
    const bucket = qrCurrentBucket();
    const ok = sent && [qrTokenFor(doc.qr_secret, bucket), qrTokenFor(doc.qr_secret, bucket - 1)].includes(sent);
    if (!ok) return res.status(403).json({ error: '⏱️ انتهت صلاحية رمز QR، يرجى مسح الرمز المعروض حالياً على الشاشة داخل القاعة مباشرة — لا يمكن استخدام رمز أو رابط أُرسل مسبقاً' });
    const exp = Date.now() + QR_TICKET_MINUTES * 60 * 1000;
    res.json({ ticket: exp + '.' + qrSignTicket(doc.qr_secret, String(doc._id), exp), minutes: QR_TICKET_MINUTES });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/public/participants-info/:id', async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'رابط غير صالح أو تمت إزالة النشاط' });
    res.json({
      activity: doc.activity || '', date: doc.date || '', organizer: doc.organizer || '',
      max_capacity: doc.max_capacity || null,
      registered_count: Array.isArray(doc.students) ? doc.students.length : 0,
      level_field_type: doc.level_field_type || 'level',
      show_birth_date: !!doc.show_birth_date,
      reg_expiry: doc.reg_expiry || doc.date || null,
      require_live_qr: !!doc.require_live_qr,
    });
  } catch(e) { res.status(404).json({ error: 'رابط غير صالح' }); }
});

// يضيف طالباً واحداً إلى قائمة المشاركين لنشاط معيّن — كابتشا + حدّ معدّل + منع التكرار بالرقم الجامعي
app.post('/api/public/participants/:id/register', async (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';

    const { captcha_token, captcha_answer } = req.body;
    const cap = publicCaptchas[captcha_token];
    if (!cap || Date.now() > cap.expires || Number(captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[captcha_token];

    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'رابط التسجيل غير صالح' });

    const todayStr = new Date().toISOString().slice(0,10);
    const effectiveExpiry = doc.reg_expiry || doc.date || null;
    if (effectiveExpiry && effectiveExpiry < todayStr)
      return res.status(400).json({ error: 'عذراً، انتهت صلاحية رابط التسجيل لهذا النشاط' });

    const students = Array.isArray(doc.students) ? doc.students : [];
    const capLimit = doc.max_capacity ? Number(doc.max_capacity) : null;
    if (capLimit && students.length >= capLimit)
      return res.status(400).json({ error: 'عذراً، اكتمل العدد المسموح به من التسجيل لهذا النشاط' });

    // تسجيل محصور بمسح رمز QR المعروض مباشرة على الشاشة داخل القاعة — يُرفَض أي رابط ثابت
    // أُعيد إرساله لاحقاً (واتساب مثلاً) لأن الرمز يتجدّد تلقائياً كل ثوانٍ معدودة
    if (doc.get('require_live_qr')) {
      const parts = String(req.body.qr_ticket || '').split('.');
      const exp = Number(parts[0]);
      const sig = parts[1] || '';
      const secretNow = doc.get('qr_secret');
      const valid = secretNow && exp && exp > Date.now() && sig === qrSignTicket(secretNow, String(doc._id), exp);
      if (!valid)
        return res.status(403).json({ error: '⏱️ انتهت صلاحية جلسة التسجيل، يرجى مسح الرمز المعروض حالياً على الشاشة داخل القاعة من جديد' });
    }

    const name  = (req.body.name   || '').trim();
    const uniId = (req.body.uni_id || '').trim();
    if (!name || !uniId)
      return res.status(400).json({ error: 'يرجى إدخال الاسم الكامل والرقم الجامعي' });

    if (students.some(s => (s.id || '').trim() === uniId))
      return res.status(400).json({ error: 'أنت مسجَّل مسبقاً في هذا النشاط بنفس الرقم الجامعي' });

    const wantBirth = !!doc.get('show_birth_date');
    const birth = String(req.body.birth_date || '').trim();
    if (wantBirth && !/^\d{4}-\d{2}-\d{2}$/.test(birth))
      return res.status(400).json({ error: 'يرجى إدخال تاريخ الميلاد' });
    students.push({
      name, id: uniId,
      ...(wantBirth ? { birth_date: birth } : {}),
      gender: req.body.gender || '', nationality: req.body.nationality || '',
      college: req.body.college || '', major: req.body.major || '',
      year: req.body.year || '', phone: req.body.phone || '', email: req.body.email || '',
    });
    doc.students = students;
    doc.markModified('students');
    await doc.save();

    res.json({ ok: true, message: 'تم تسجيل حضورك بنجاح ضمن قائمة المشاركين', count: students.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ إدخال تاريخ الميلاد ذاتياً للمسجَّلين مسبقاً (نشاط مفعَّل فيه تاريخ الميلاد): بحث بالرقم الجامعي ثم إدخال التاريخ لمرة واحدة ══
const birthTickets = {};   // ticket -> { pid, uni_id, expires }
app.get('/api/public/participants/:id/birth-info', async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc || !doc.show_birth_date) return res.status(404).json({ error: 'الرابط غير صالح أو غير مفعَّل لهذا النشاط' });
    res.json({ activity: doc.activity || '', date: doc.date || '' });
  } catch(e) { res.status(404).json({ error: 'رابط غير صالح' }); }
});
app.post('/api/public/participants/:id/birth-lookup', async (req, res) => {
  try {
    const cap = publicCaptchas[req.body.captcha_token];
    if (!cap || Date.now() > cap.expires || Number(req.body.captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[req.body.captcha_token];
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc || !doc.show_birth_date) return res.status(404).json({ error: 'الرابط غير صالح أو غير مفعَّل لهذا النشاط' });
    const uniId = String(req.body.uni_id || '').trim();
    if (!uniId) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const st = (doc.students || []).find(x => String(x.id || '').trim() === uniId);
    if (!st) return res.status(404).json({ error: 'الرقم الجامعي غير مسجَّل في كشف هذا النشاط' });
    if (st.birth_date) return res.json({ name: st.name, done: true, message: 'تاريخ ميلادك مسجَّل مسبقاً، وللتعديل يرجى مراجعة الإدارة' });
    const ticket = crypto.randomBytes(16).toString('hex');
    birthTickets[ticket] = { pid: String(doc._id), uni_id: uniId, expires: Date.now() + 10 * 60 * 1000 };
    res.json({ name: st.name, done: false, ticket });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/public/participants/:id/birth-save', async (req, res) => {
  try {
    const t = birthTickets[req.body.ticket];
    if (!t || t.pid !== String(req.params.id) || Date.now() > t.expires)
      return res.status(403).json({ error: 'انتهت صلاحية الجلسة، يرجى إدخال الرقم الجامعي من جديد' });
    const birth = String(req.body.birth_date || '').trim();
    const bd = new Date(birth + 'T00:00:00Z');
    const yr = Number(birth.slice(0, 4));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birth) || isNaN(bd) || yr < 1950 || yr > new Date().getFullYear() - 10)
      return res.status(400).json({ error: 'يرجى إدخال تاريخ ميلاد صحيح' });
    const doc = await models['participants'].findById(req.params.id);
    if (!doc || !doc.get('show_birth_date')) return res.status(404).json({ error: 'الرابط غير صالح' });
    const students = Array.isArray(doc.students) ? doc.students : [];
    const idx = students.findIndex(x => String(x.id || '').trim() === t.uni_id);
    if (idx === -1) return res.status(404).json({ error: 'الرقم الجامعي غير مسجَّل في الكشف' });
    if (students[idx].birth_date) { delete birthTickets[req.body.ticket]; return res.json({ ok: true, already: true, message: 'تاريخ ميلادك مسجَّل مسبقاً' }); }
    students[idx].birth_date = birth;
    doc.students = students;
    doc.markModified('students');
    await doc.save();
    delete birthTickets[req.body.ticket];
    res.json({ ok: true, name: students[idx].name, message: 'تم تسجيل تاريخ ميلادك بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تسجيل حضور طالب مسجَّل مسبقاً فقط (لا يُقبل حضور غير مسجَّل بالكشف الأصلي) — بلا كابتشا لضمان السرعة عند الباب
app.post('/api/public/participants/:id/attend', async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'رابط الحضور غير صالح' });

    const uniId = (req.body.uni_id || '').trim();
    if (!uniId) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });

    const students = Array.isArray(doc.students) ? doc.students : [];
    const idx = students.findIndex(s => (s.id || '').trim() === uniId);
    if (idx === -1)
      return res.status(404).json({ error: 'أنت غير مسجَّل في هذا النشاط. يرجى التسجيل أولاً من رابط التسجيل قبل تسجيل الحضور' });

    if (students[idx].attended) {
      return res.json({ ok: true, already: true, name: students[idx].name, message: 'تم تسجيل حضورك مسبقاً لهذا النشاط' });
    }

    students[idx].attended = true;
    students[idx].attend_time = new Date().toISOString();
    doc.students = students;
    doc.markModified('students');
    await doc.save();

    res.json({ ok: true, name: students[idx].name, message: 'تم تسجيل حضورك بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ تسجيل/إلغاء حضور طالب معيّن مباشرة من شاشة تعديل المشاركين (استخدام داخلي للموظفين) ══
app.post('/api/participants/:id/mark-attendance', auth(['admin','editor','coordinator','manager']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'السجل غير موجود' });
    if (['coordinator','manager'].includes(req.user.role) && req.user.department && doc.organizer && doc.organizer !== req.user.department)
      return res.status(403).json({ error: 'هذا السجل لا يتبع الجهة المرتبطة بحسابك' });

    const uniId = (req.body.uni_id || '').trim();
    const attended = !!req.body.attended;
    if (!uniId) return res.status(400).json({ error: 'الرقم الجامعي مفقود' });

    const students = Array.isArray(doc.students) ? doc.students : [];
    const idx = students.findIndex(s => (s.id || '').trim() === uniId);
    if (idx === -1) return res.status(404).json({ error: 'لم يُعثَر على هذا الطالب ضمن كشف المشاركين' });

    students[idx].attended = attended;
    students[idx].attend_time = attended ? new Date().toISOString() : '';
    doc.students = students;
    doc.markModified('students');
    await doc.save();

    res.json({ ok: true, attended, attend_time: students[idx].attend_time, message: attended ? 'تم تسجيل الحضور' : 'تم إلغاء تسجيل الحضور' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ إرسال بريد إلكتروني جماعي لمشاركي/حاضري نشاط عبر Brevo (بند مستقل قابل للإزالة بسهولة:
// يكفي حذف هذا القسم + متغيّر BREVO_API_KEY من Railway + زر "📧 إرسال بريد" من quality.js) ══
async function sendBrevoEmail(toEmail, toName, subject, htmlContent) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error('لم يتم ضبط مفتاح خدمة البريد (BREVO_API_KEY) بعد من إعدادات Railway');
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({
      sender: { name: 'عمادة شؤون الطلبة — الجامعة الأردنية', email: process.env.BREVO_SENDER_EMAIL || 'no-reply@ju.edu.jo' },
      to: [{ email: toEmail, name: toName || undefined }],
      subject,
      htmlContent,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(()=> '');
    throw new Error('فشل إرسال البريد لـ ' + toEmail + ': ' + res.status + ' ' + body.slice(0,200));
  }
}

app.post('/api/participants/:id/send-email', auth(['admin']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'السجل غير موجود' });
    if (['coordinator','manager'].includes(req.user.role) && req.user.department && doc.organizer && doc.organizer !== req.user.department)
      return res.status(403).json({ error: 'هذا السجل لا يتبع الجهة المرتبطة بحسابك' });

    const { subject, message, target } = req.body;
    if (!subject || !message) return res.status(400).json({ error: 'يرجى إدخال عنوان ونص الرسالة' });

    let students = Array.isArray(doc.students) ? doc.students : [];
    if (target === 'attended') students = students.filter(s => s.attended);
    students = students.filter(s => (s.email || '').trim());
    if (!students.length) return res.status(400).json({ error: 'لا يوجد أي طالب ضمن هذه المجموعة لديه بريد إلكتروني مُسجَّل' });

    const htmlContent = `<div dir="rtl" style="font-family:Tajawal,Arial,sans-serif;font-size:15px;line-height:1.8;color:#222">${String(message).replace(/\n/g,'<br>')}</div>`;
    const results = await Promise.allSettled(students.map(s => sendBrevoEmail(s.email.trim(), s.name, subject, htmlContent)));
    const sent = results.filter(r => r.status === 'fulfilled').length;
    const failed = results.length - sent;
    const firstError = results.find(r => r.status === 'rejected')?.reason?.message || '';

    doc.email_sent = sent > 0 ? true : doc.email_sent;
    doc.email_sent_at = sent > 0 ? new Date() : doc.email_sent_at;
    doc.email_sent_count = sent > 0 ? sent : doc.email_sent_count;
    await doc.save();

    res.json({
      ok: sent > 0, sent, failed, total: students.length,
      message: sent > 0
        ? `تم إرسال ${sent} رسالة بنجاح${failed?` (فشل ${failed})`:''}`
        : `فشل إرسال كل الرسائل (${failed}). السبب: ${firstError || 'غير معروف'}`,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

const EVAL_QUESTIONS = [
  'طريقة الإعلان عن الفعالية مناسبة',
  'تم دعوتي للحضور قبل مدة مناسبة',
  'برنامج الفعالية وأهدافها واضحة ومحكمة',
  'مدة وتوقيت الفعالية مناسب',
  'الموضوعات التي تضمّنتها الفعالية مرتبطة بالأهداف وحقّقتها',
  'موضوعات الفعالية متكاملة وتسير في تسلسل منطقي',
  'موضوعات الفعالية مثيرة ومرتبطة باهتماماتي',
  'تم إعطاء الفرصة للمشاركين للاستفسار وتقديم المقترحات',
  'أضافت الفعالية لي معارف وخبرات جديدة',
  'تم التعامل مع المشاركين باحترام ومهنية',
  'مكان الفعالية مناسب',
  'أنا راضٍ عن الفعالية بشكل عام',
];
// خيارات الإجابة الخمسة (يجب أن تطابق حرفياً قائمة EVAL_SCALE في public/eval.html)
const EVAL_SCALE = ['ممتازة','جيدة جداً','جيد','مقبول','ضعيف'];

// ══ رابط عام لاستبانة تقييم فعالية (بدون تسجيل دخول) ══
app.get('/api/public/eval-info/:id', async (req, res) => {
  try {
    const doc = await models['activity_evaluations'].findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'رابط غير صالح أو تمت إزالة النشاط' });
    res.json({
      activity: doc.activity || '', date: doc.date || '', organizer: doc.organizer || '',
      response_count: Array.isArray(doc.responses) ? doc.responses.length : 0,
    });
  } catch(e) { res.status(404).json({ error: 'رابط غير صالح' }); }
});

// يضيف إجابة استبانة واحدة — كابتشا فقط (بلا حدّ معدّل، بنفس سياسة apply/register) + منع التكرار بالرقم الجامعي
app.post('/api/public/eval/:id/submit', async (req, res) => {
  try {
    const { captcha_token, captcha_answer } = req.body;
    const cap = publicCaptchas[captcha_token];
    if (!cap || Date.now() > cap.expires || Number(captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[captcha_token];

    const doc = await models['activity_evaluations'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'رابط الاستبانة غير صالح' });

    const uniId = (req.body.uni_id || '').trim();
    if (!uniId) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });

    const responses = Array.isArray(doc.responses) ? doc.responses : [];
    if (responses.some(r => (r.uni_id || '').trim() === uniId))
      return res.status(400).json({ error: 'لقد قمتِ/قمتَ بتعبئة هذه الاستبانة مسبقاً بنفس الرقم الجامعي' });

    const answers = Array.isArray(req.body.answers) ? req.body.answers : [];
    if (answers.length !== EVAL_QUESTIONS.length || answers.some(a => !EVAL_SCALE.includes(a)))
      return res.status(400).json({ error: 'يرجى الإجابة على جميع الأسئلة' });

    responses.push({
      uni_id: uniId,
      answers,
      comments: (req.body.comments || '').trim(),
      submitted_at: new Date().toISOString(),
    });
    doc.responses = responses;
    doc.markModified('responses');
    await doc.save();

    res.json({ ok: true, message: 'تم إرسال تقييمك بنجاح، شاكرين لك وقتك', count: responses.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

function auth(roles = []) {
  return async (req, res, next) => {
    let u = null;
    try { u = await getSession((req.headers.authorization||'').replace('Bearer ','')); } catch(e) { return res.status(500).json({ error: 'تعذّر التحقق من الجلسة' }); }
    if (!u) return res.status(401).json({ error: 'يرجى تسجيل الدخول' });
    if (roles.length && !roles.includes(u.role))
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    // حساب «شاشة الحضور» محصور بالمسارات التي تذكره صراحةً فقط (لا يدخل مسارات auth() المفتوحة لكل مستخدم)
    if (u.role === 'attendance_screen' && !roles.includes('attendance_screen'))
      return res.status(403).json({ error: 'ليس لديك صلاحية' });
    req.user = u; next();
  };
}

// ══ Users ══
app.get('/api/users', auth(['admin']), async (req, res) => {
  const users = await User.find({}, { password: 0 });
  res.json(users);
});

app.post('/api/users', auth(['admin']), async (req, res) => {
  try {
    const { username, password, fullName, role, department } = req.body;
    if (!username||!password||!fullName||!role)
      return res.status(400).json({ error: 'يرجى ملء جميع الحقول' });
    const exists = await User.findOne({ username });
    if (exists) return res.status(400).json({ error: 'اسم المستخدم موجود بالفعل' });
    const user = await User.create({ username, password: bcrypt.hashSync(password,10), fullName, role, department: department||'' });
    res.json({ id: user._id, message: 'تم إنشاء المستخدم' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', auth(['admin']), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (user?.username === 'admin')
      return res.status(400).json({ error: 'لا يمكن حذف المدير الرئيسي' });
    await User.findByIdAndDelete(req.params.id);
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/users/:id/change-password', auth(['admin']), async (req, res) => {
  try {
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 4)
      return res.status(400).json({ error: 'يرجى إدخال كلمة سر لا تقل عن 4 خانات' });
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
    user.password = bcrypt.hashSync(newPassword, 10);
    await user.save();
    res.json({ message: 'تم تغيير كلمة السر بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ بند مؤقت: التفوق الفني — إدارة داخلية (admin فقط) ══
app.get('/api/talent_excellence', auth(['admin']), async (req, res) => {
  try {
    let query = {};
    const { q, status, activity, governorate } = req.query;
    if (status) query.status = status;
    if (governorate) query.governorate = governorate;
    if (activity) query.activity_types = activity;
    let docs = await TalentApp.find(query).sort({ createdAt: -1 }).lean();
    if (q) {
      const ql = q.toLowerCase();
      docs = docs.filter(d => JSON.stringify(d).toLowerCase().includes(ql));
    }
    res.json(docs.map(d => ({ ...d, id: String(d._id), _id: String(d._id) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/talent_excellence/settings', auth(['admin']), async (req, res) => {
  try {
    const s = await TalentSettings.findOne({ key: 'talent_excellence' }).lean();
    res.json({ close_date: s?.close_date || null, committee_members: s?.committee_members || [] });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/talent_excellence/settings', auth(['admin']), async (req, res) => {
  try {
    await TalentSettings.findOneAndUpdate(
      { key: 'talent_excellence' },
      { key: 'talent_excellence', close_date: req.body.close_date || null, committee_members: Array.isArray(req.body.committee_members) ? req.body.committee_members : [] },
      { upsert: true }
    );
    res.json({ message: 'تم الحفظ' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/talent_excellence/:id', auth(['admin']), async (req, res) => {
  try {
    const doc = await TalentApp.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'غير موجود' });
    res.json({ ...doc, id: String(doc._id), _id: String(doc._id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/talent_excellence/:id', auth(['admin']), async (req, res) => {
  try {
    await TalentApp.findByIdAndUpdate(req.params.id, { ...req.body, updated_by: req.user.username, updatedAt: new Date() }, { new: true });
    res.json({ message: 'تم التحديث' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/talent_excellence/:id', auth(['admin']), async (req, res) => {
  try {
    await TalentApp.findByIdAndDelete(req.params.id);
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ بند مؤقت: التفوق الرياضي — إدارة داخلية (admin فقط) ══
app.get('/api/sports_excellence', auth(['admin','sports_reviewer','fitness_coach']), async (req, res) => {
  try {
    let query = {};
    const { q, status, activity, governorate } = req.query;
    if (status) query.status = status;
    if (governorate) query.governorate = governorate;
    if (activity) query.game_types = activity;
    let docs = await SportsApp.find(query).sort({ createdAt: -1 }).lean();
    if (q) {
      const ql = q.toLowerCase();
      docs = docs.filter(d => JSON.stringify(d).toLowerCase().includes(ql));
    }
    res.json(docs.map(d => ({ ...d, id: String(d._id), _id: String(d._id) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sports_excellence/settings', auth(['admin','sports_reviewer','fitness_coach']), async (req, res) => {
  try {
    const s = await SportsSettings.findOne({ key: 'sports_excellence' }).lean();
    const activeGames = Array.isArray(s?.active_games) && s.active_games.length ? s.active_games : SPORTS_GAME_TYPES;
    res.json({ close_date: s?.close_date || null, committee_members_by_game: s?.committee_members_by_game || {}, higher_committee: s?.higher_committee || [], active_games: activeGames, ability_test_pass_threshold: (s?.ability_test_pass_threshold != null ? s.ability_test_pass_threshold : 25) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/sports_excellence/settings', auth(['admin']), async (req, res) => {
  try {
    const activeGames = Array.isArray(req.body.active_games) ? req.body.active_games.filter(g => SPORTS_GAME_TYPES.includes(g)) : SPORTS_GAME_TYPES;
    const threshold = parseFloat(req.body.ability_test_pass_threshold);
    await SportsSettings.findOneAndUpdate(
      { key: 'sports_excellence' },
      { key: 'sports_excellence', close_date: req.body.close_date || null, committee_members_by_game: (req.body.committee_members_by_game && typeof req.body.committee_members_by_game === 'object') ? req.body.committee_members_by_game : {}, higher_committee: Array.isArray(req.body.higher_committee) ? req.body.higher_committee : [], active_games: activeGames, ability_test_pass_threshold: (!isNaN(threshold) ? threshold : 25) },
      { upsert: true }
    );
    res.json({ message: 'تم الحفظ' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ إعدادات عامة (إظهار/إخفاء قسمَي التفوق الفني والرياضي بالقائمة الجانبية) ══
// GET متاح لأي مستخدم مسجَّل دخول (كل الأدوار تحتاج معرفة الحالة الحالية لبناء القائمة الجانبية بشكل صحيح)
const SYS_KEYS = ['show_talent','show_sports','show_rooms','show_courses','show_finance','show_ramadan','show_festival','show_installment'];
app.get('/api/system_settings', auth(), async (req, res) => {
  try {
    const s = await SystemSettings.findOne({ key: 'general' }).lean();
    const out = {}; SYS_KEYS.forEach(k => out[k] = s?.[k] !== false);
    res.json(out);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/system_settings', auth(['admin']), async (req, res) => {
  try {
    const set = { key: 'general' };
    SYS_KEYS.forEach(k => { if (typeof req.body[k] === 'boolean') set[k] = req.body[k]; });
    await SystemSettings.updateOne({ key: 'general' }, { $set: set }, { upsert: true });
    res.json({ message: 'تم الحفظ' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ نظام تقسيط الرسوم الجامعية — إدارة قائمة الطلبة المقبولين بالتقسيط (admin فقط) ══
app.get('/api/installment_plan', auth(['admin']), async (req, res) => {
  try {
    const list = await InstallmentPlan.find({}).sort({ university_id: 1 }).lean();
    res.json(list.map(d => ({ ...d, id: String(d._id) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// لصق قائمة نصية — كل سطر: [الرقم التسلسلي اختياري] ثم رقم جامعي ثم الكلية — الفاصل: تاب أو فاصلة أو عدة مسافات
// إن كان أول عنصرين بالسطر رقمين وبقي بعدهما نص (الكلية)، يُعتبر الأول رقماً تسلسلياً والثاني رقماً جامعياً؛
// وإلا فالعنصر الأول هو الرقم الجامعي مباشرة (توافقاً مع الصيغة القديمة بلا رقم تسلسلي)
// mode: 'replace' يمسح القائمة الحالية بالكامل قبل الإضافة، 'append' يضيف/يحدّث فوق القائمة الحالية
app.post('/api/installment_plan/bulk', auth(['admin']), async (req, res) => {
  try {
    const text = String(req.body.text || '');
    const mode = req.body.mode === 'append' ? 'append' : 'replace';
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const rows = [];
    for (const line of lines) {
      const parts = line.split(/\t|,|\s{2,}/).map(p => p.trim()).filter(p => p !== '');
      if (!parts.length) continue;
      let serial_number = '', university_id, college;
      if (parts.length >= 3 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
        serial_number = parts[0];
        university_id = parts[1];
        college = parts.slice(2).join(' ').trim();
      } else {
        university_id = parts[0];
        college = parts.slice(1).join(' ').trim();
      }
      if (!/^\d+$/.test(university_id)) continue; // تجاهل أي سطر لا يحتوي رقماً جامعياً صحيحاً
      rows.push({ serial_number, university_id, college });
    }
    if (!rows.length) return res.status(400).json({ error: 'تعذّر العثور على أي رقم جامعي صالح ضمن النص المُدخَل' });

    if (mode === 'replace') await InstallmentPlan.deleteMany({});
    // كتابة دفعة واحدة (bulkWrite) بدل حلقة await متسلسلة لكل سطر — مع قوائم بالمئات/الآلاف
    // كانت الحلقة المتسلسلة تعني مئات رحلات الذهاب والإياب مع قاعدة البيانات، ما قد يستغرق دقائق
    // ويتسبب أحياناً بانتهاء مهلة الخادم (timeout) قبل اكتمال الحفظ
    const ops = rows.map(r => ({
      updateOne: { filter: { university_id: r.university_id }, update: { $set: r }, upsert: true }
    }));
    if (ops.length) await InstallmentPlan.bulkWrite(ops, { ordered: false });
    const total = await InstallmentPlan.countDocuments({});
    res.json({ message: `تم حفظ ${rows.length} سجل بنجاح`, added: rows.length, total });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/installment_plan/:id', auth(['admin']), async (req, res) => {
  try {
    await InstallmentPlan.findByIdAndDelete(req.params.id);
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// حذف القائمة بالكامل — مسار POST صريح (وليس DELETE بلا مُعرِّف) لتفادي أي التباس أو حجب
// قد تفرضه طبقات وسيطة (Proxy/CDN) على طلبات DELETE بلا معرّف مورد محدَّد
app.post('/api/installment_plan/clear-all', auth(['admin']), async (req, res) => {
  try {
    const r = await InstallmentPlan.deleteMany({});
    res.json({ message: 'تم حذف القائمة بالكامل', deleted: r.deletedCount || 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// استيراد دفعة طلبة (Excel/CSV) دفعة واحدة: تنظيف القيم + تحديث السجل إن وُجد الرقم الجامعي + إرجاع تفاصيل الفشل
app.post('/api/students/bulk', auth(['admin','editor']), async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ error: 'لا توجد صفوف للاستيراد' });
    const clean = v => String(v == null ? '' : v).replace(/[\u00A0\u200B-\u200F]/g, ' ').replace(/\s+/g, ' ').trim();
    const ops = []; const failed = []; const seen = new Set();
    rows.forEach((r, i) => {
      const rec = {};
      ['student_id','name','gender','college','major','activity','excellence_year','phone'].forEach(k => rec[k] = clean(r[k]));
      if (OLD_SING_ACT.test(rec.activity)) rec.activity = MERGED_ACT;   // الاستيراد القديم بأسماء الغناء/العزف يُدمَج تلقائياً
      if (!rec.student_id || !rec.name) { failed.push({ row: i + 2, reason: 'بلا اسم أو رقم جامعي' }); return; }
      if (seen.has(rec.student_id)) { failed.push({ row: i + 2, reason: 'رقم جامعي مكرر داخل الملف' }); return; }
      seen.add(rec.student_id);
      rec.admission_basis = 'التفوق الفني';
      ops.push({ updateOne: { filter: { student_id: rec.student_id }, update: { $set: rec, $setOnInsert: { created_by: req.user.username } }, upsert: true } });
    });
    let inserted = 0, updated = 0;
    if (ops.length) { const r = await models['students'].bulkWrite(ops, { ordered: false }); inserted = r.upsertedCount || 0; updated = r.modifiedCount || 0; }
    res.json({ inserted, updated, matched: ops.length, failed });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ ملف الطالب الموحد: يجمع ما للطالب في الأقسام المختلفة بالرقم الجامعي (admin/editor) ══
app.get('/api/student-profile/:sid', auth(['admin','editor']), async (req, res) => {
  try {
    const sid = String(req.params.sid || '').trim();
    if (!sid) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const ids = [...new Set([sid, sid.replace(/^0+/, ''), sid.padStart(7, '0')])].filter(Boolean);
    const month = ammanParts().date.slice(0, 7);
    const [talent, visitsAll, excuses, parts, achs, inst] = await Promise.all([
      models['students'].findOne({ student_id: { $in: ids } }).lean(),
      TalentVisit.find({ student_id: { $in: ids } }).sort({ date: -1, time: -1 }).lean(),
      TalentExcuse.find({ student_id: { $in: ids } }).sort({ from: -1 }).lean(),
      models['participants'].find({ 'students.id': { $in: ids } }).select('activity date organizer students').lean(),
      models['achievements'].find({ student_id: { $in: ids } }).sort({ ach_date: -1 }).lean(),
      InstallmentPlan.findOne({ university_id: { $in: ids } }).lean(),
    ]);
    const mine = d => (d.students || []).find(x => ids.includes(String(x.id || '').trim())) || {};
    const participations = parts.map(d => { const x = mine(d); return { activity: d.activity, date: d.date, organizer: d.organizer || '', attended: !!x.attended, name: x.name || '' }; })
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const name = (talent && talent.name) || (participations.find(x => x.name) || {}).name || (achs[0] && achs[0].student_name) || '';
    if (!talent && !participations.length && !achs.length && !inst && !visitsAll.length)
      return res.status(404).json({ error: 'لا توجد أي بيانات لهذا الرقم الجامعي في النظام' });
    res.json({
      student_id: sid, name,
      talent: talent ? { name: talent.name, gender: talent.gender || '', college: talent.college || '', major: talent.major || '', activity: talent.activity || '', excellence_year: talent.excellence_year || '', phone: talent.phone || '' } : null,
      attendance: { total: visitsAll.length, this_month: visitsAll.filter(v => v.date.startsWith(month)).length, month, recent: visitsAll.slice(0, 10).map(visitDto) },
      excuses: excuses.map(excDto),
      participations,
      achievements: achs.map(a => ({ work: a.work || '', date: a.ach_date || '', activity: a.activity || '', honor: a.honor === 'نعم', honor_reason: a.honor_reason || '' })),
      installment: inst ? { serial_number: inst.serial_number || '', college: inst.college || '' } : null,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ لوحة الأمان (admin): سجل العمليات + نسخة احتياطية كاملة قابلة للتنزيل ══
app.get('/api/admin/audit-log', auth(['admin']), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const filter = q ? { $or: [{ user: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') } }, { action: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') } }] } : {};
    const rows = await AuditLog.find(filter).sort({ at: -1 }).limit(Math.min(Number(req.query.limit) || 200, 1000)).lean();
    res.json(rows.map(r => ({ at: r.at, user: r.user, role: r.role || '', action: r.action, ip: r.ip || '' })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

const BACKUP_SKIP = new Set(['sessions_store', 'audit_log']);
app.get('/api/admin/backup-info', auth(['admin']), async (req, res) => {
  try {
    const db = mongoose.connection.db;
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.') && !BACKUP_SKIP.has(n));
    const counts = [];
    for (const n of names) counts.push({ name: n, count: await db.collection(n).estimatedDocumentCount() });
    const last = await AuditLog.findOne({ action: 'تنزيل نسخة احتياطية' }).sort({ at: -1 }).lean();
    res.json({ collections: counts.sort((a, b) => b.count - a.count), last_backup_at: last ? last.at : null, last_backup_by: last ? last.user : '' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// نسخة احتياطية كاملة (JSON، تُبثّ تدريجياً لتفادي ضغط الذاكرة). تحتوي بيانات حساسة (وكلمات المرور المشفَّرة) — تُحفظ في مكان آمن
app.get('/api/admin/backup', auth(['admin']), async (req, res) => {
  try {
    const db = mongoose.connection.db;
    const names = (await db.listCollections().toArray()).map(c => c.name).filter(n => !n.startsWith('system.') && !BACKUP_SKIP.has(n));
    const EJ = mongoose.mongo.BSON && mongoose.mongo.BSON.EJSON;
    const ser = d => EJ ? EJ.stringify(d, { relaxed: false }) : JSON.stringify(d);
    const p = ammanParts();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ju-dsa-backup-${p.date}-${p.time.slice(0,5).replace(':','')}.json"`);
    res.write('{"exported_at":' + JSON.stringify(new Date().toISOString()) + ',"format":' + JSON.stringify(EJ ? 'EJSON' : 'JSON') + ',"collections":{');
    let first = true;
    for (const n of names) {
      res.write((first ? '' : ',') + JSON.stringify(n) + ':['); first = false;
      let i = 0;
      for await (const d of db.collection(n).find({})) { res.write((i++ ? ',' : '') + ser(d)); }
      res.write(']');
    }
    res.end('}}');
    auditLog(req.user.username, 'تنزيل نسخة احتياطية', { role: req.user.role, ip: req.ip, collections: names.length });
  } catch(e) { if (!res.headersSent) res.status(500).json({ error: e.message }); else res.end(); }
});

// ══════════════════════════════════════════════════════════════
// حضور طلبة التفوق الفني (نمط الزيارة المستمرة): رمز QR متجدد لكل نشاط يُعرض على شاشة في مكان النشاط،
// والطالب يمسحه في أي وقت خلال الدوام (٨:٠٠–١٥:٠٠) فتُسجَّل زيارة واحدة له في اليوم بتاريخها ويومها ووقتها.
// ══════════════════════════════════════════════════════════════
const TalentVisit = mongoose.model('talent_visit', new mongoose.Schema({}, { strict:false, timestamps:true }));
const TalentAttendCfg = mongoose.model('talent_attend_cfg', new mongoose.Schema({}, { strict:false }));
const ATT_OPEN = '08:00:00', ATT_CLOSE = '16:00:00';
const ATT_TICKET_MINUTES = 2;
const ATT_WINDOW_SECONDS = 10;   // مدة تجدد رمز الحضور (مستقلة عن رمز التسجيل داخل القاعة)
const ATT_ROLES = ['admin','editor'];
const ATT_SCREEN_ROLES = ['admin','editor','attendance_screen'];   // شاشة الرمز + زيارات اليوم فقط
function ammanParts(d = new Date()) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Amman', year:'numeric', month:'2-digit', day:'2-digit' }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone:'Asia/Amman', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false }).format(d);
  const day = new Intl.DateTimeFormat('ar-JO', { timeZone:'Asia/Amman', weekday:'long' }).format(d);
  return { date, time, day };
}
function dayNameOf(dateStr) {
  return new Intl.DateTimeFormat('ar-JO', { timeZone:'UTC', weekday:'long' }).format(new Date(dateStr + 'T12:00:00Z'));
}
async function attSecretFor(activity) {
  let cfg = await TalentAttendCfg.findOne({ activity }).lean();
  if (cfg && cfg.qr_secret) return cfg.qr_secret;
  await TalentAttendCfg.updateOne({ activity }, { $setOnInsert: { activity, qr_secret: crypto.randomBytes(16).toString('hex') } }, { upsert: true });
  cfg = await TalentAttendCfg.findOne({ activity }).lean();
  return cfg && cfg.qr_secret;
}
const visitDto = v => ({ id: String(v._id), student_id: v.student_id, name: v.name, college: v.college || '', activity: v.activity, date: v.date, day: v.day, time: v.time, manual: !!v.manual });

// شاشة الرمز: الرمز الحالي + زيارات اليوم لهذا النشاط (تحديث مباشر)
app.get('/api/talent-attendance/qr-token', auth(ATT_SCREEN_ROLES), async (req, res) => {
  try {
    let activity = String(req.query.activity || '').trim();
    if (req.user.role === 'attendance_screen' && req.user.department) activity = req.user.department;   // الحساب المرتبط بنشاط لا يستطيع تغييره
    if (!activity) return res.status(400).json({ error: 'يرجى تحديد النشاط' });
    const secret = await attSecretFor(activity);
    if (!secret) return res.status(500).json({ error: 'تعذّر إنشاء مفتاح الرمز' });
    const token = qrTokenFor(secret, qrCurrentBucket(ATT_WINDOW_SECONDS));
    const ttl = ATT_WINDOW_SECONDS - (Math.floor(Date.now() / 1000) % ATT_WINDOW_SECONDS);
    const today = ammanParts().date;
    const visits = await TalentVisit.find({ activity, date: today }).sort({ time: -1 }).lean();
    res.json({ token, ttl, window: ATT_WINDOW_SECONDS, count: visits.length, visits: visits.map(visitDto) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/talent-attendance/activities', auth(ATT_SCREEN_ROLES), (req, res) => {
  if (req.user.role === 'attendance_screen' && req.user.department) return res.json([req.user.department]);
  res.json(['المرسم الجامعي','الغناء والعزف','الأداء الحركي','الحرف اليدوية','الخط العربي','المسرح الجامعي']);
});

// زيارات يوم محدد أو فترة (from..to؛ بلا to يُعتبر يوماً واحداً) — كل الأنشطة أو نشاط محدد، مع فلاتر الكلية والجنس
app.get('/api/talent-attendance/today', auth(ATT_SCREEN_ROLES), async (req, res) => {
  try {
    if (req.user.role === 'attendance_screen') { req.query.date = undefined; req.query.from = undefined; req.query.to = undefined; req.query.college = undefined; req.query.gender = undefined; if (req.user.department) req.query.activity = req.user.department; }
    const isD = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const from = isD(req.query.from) ? req.query.from : ammanParts().date;
    let to = isD(req.query.to) ? req.query.to : from;
    if (to < from) to = from;
    const q = { date: { $gte: from, $lte: to } };
    if (req.query.activity) q.activity = String(req.query.activity);
    ['college','gender'].forEach(k => { if (req.query[k]) q[k] = String(req.query[k]); });
    const visits = await TalentVisit.find(q).sort({ date: 1, time: 1 }).lean();
    res.json({ from, to, day: dayNameOf(from), visits: visits.map(visitDto) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── الأعذار المقبولة (طبي / عدم تسجيل خلال الفصل): طالب + فترة؛ الطالب المعذور لا يُعدّ مخالفاً في التقرير الشهري ──
const TalentExcuse = mongoose.model('talent_excuse', new mongoose.Schema({}, { strict:false, timestamps:true }));
const ATT_EXCUSE_TYPES = ['عذر طبي', 'عدم التسجيل خلال الفصل'];
const ATT_REQUIRED_MONTH = 8;
const excDto = e => ({ id: String(e._id), student_id: e.student_id, name: e.name || '', type: e.type, from: e.from, to: e.to, note: e.note || '' });
app.get('/api/talent-attendance/excuses', auth(ATT_ROLES), async (req, res) => {
  try {
    const q = {}; if (req.query.student_id) q.student_id = String(req.query.student_id);
    const list = await TalentExcuse.find(q).sort({ from: -1 }).lean();
    res.json(list.map(excDto));
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/talent-attendance/excuses', auth(ATT_ROLES), async (req, res) => {
  try {
    const isD = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const sid = String(req.body.student_id || '').trim();
    const type = ATT_EXCUSE_TYPES.includes(req.body.type) ? req.body.type : '';
    if (!sid || !type || !isD(req.body.from) || !isD(req.body.to) || req.body.to < req.body.from)
      return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي ونوع العذر وفترة صحيحة (من – إلى)' });
    const st = await models['students'].findOne({ student_id: sid }).lean();
    if (!st) return res.status(404).json({ error: 'الرقم الجامعي غير مسجَّل ضمن طلبة التفوق الفني' });
    await TalentExcuse.create({ student_id: sid, name: st.name, type, from: req.body.from, to: req.body.to, note: String(req.body.note || '').trim(), created_by: req.user.username });
    res.json({ message: 'تم' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/talent-attendance/excuses/delete', auth(ATT_ROLES), async (req, res) => {
  try { await TalentExcuse.findByIdAndDelete(String(req.body.id || '')); res.json({ message: 'تم' }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// التقرير الشهري: كل طالب (بحسب الفلاتر) مع عدد أيام زيارته، توزيعها على أسابيع الشهر (الأحد–الخميس)، وحالة الاستيفاء (٨ زيارات)
app.get('/api/talent-attendance/report', auth(ATT_ROLES), async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : ammanParts().date.slice(0, 7);
    const sq = {};
    ['activity','college','gender'].forEach(k => { if (req.query[k]) sq[k] = String(req.query[k]); });
    const studs = await models['students'].find(sq).lean();
    const vq = { date: { $regex: '^' + month } };
    if (req.query.activity) vq.activity = String(req.query.activity);
    const visits = await TalentVisit.find(vq).sort({ date: 1, time: 1 }).lean();
    const by = {};
    visits.forEach(v => { (by[v.student_id] = by[v.student_id] || []).push(v); });
    // أسابيع الشهر: كل أسبوع يبدأ يوم أحد
    const [Y, M] = month.split('-').map(Number);
    const first = new Date(Date.UTC(Y, M - 1, 1)), lastDay = new Date(Date.UTC(Y, M, 0));
    const wk0 = new Date(first); wk0.setUTCDate(wk0.getUTCDate() - wk0.getUTCDay());
    const weeks = [];
    for (let d = new Date(wk0); d <= lastDay; d.setUTCDate(d.getUTCDate() + 7)) {
      const s0 = d.toISOString().slice(0, 10); const e0 = new Date(d); e0.setUTCDate(e0.getUTCDate() + 4);
      weeks.push({ start: s0, end: e0.toISOString().slice(0, 10) });
    }
    const weekIdx = date => Math.min(weeks.length - 1, Math.max(0, Math.floor((new Date(date + 'T00:00:00Z') - wk0) / (7 * 86400000))));
    const mStart = month + '-01', mEnd = lastDay.toISOString().slice(0, 10);
    const excs = await TalentExcuse.find({ from: { $lte: mEnd }, to: { $gte: mStart } }).lean();
    const excBy = {}; excs.forEach(e => { (excBy[e.student_id] = excBy[e.student_id] || []).push(e); });
    const rows = studs.map(st => {
      const vs = by[String(st.student_id)] || [];
      const last = vs[vs.length - 1];
      const w = weeks.map(() => 0); vs.forEach(v => { w[weekIdx(v.date)]++; });
      const ex = excBy[String(st.student_id)] || [];
      const status = vs.length >= ATT_REQUIRED_MONTH ? 'met' : (ex.length ? 'excused' : 'not_met');
      return { student_id: st.student_id, name: st.name, college: st.college || '', gender: st.gender || '', activity: st.activity || '', phone: st.phone || '',
        days: vs.length, last: last ? last.date + ' ' + last.time.slice(0, 5) : '', weeks: w, status, excuse: ex.map(e => e.type).join('، ') };
    }).sort((a, b) => b.days - a.days || String(a.name).localeCompare(String(b.name), 'ar'));
    const cnt = k => rows.filter(r => r.status === k).length;
    res.json({ month, required: ATT_REQUIRED_MONTH, weeks, rows, summary: { students: rows.length, visited: rows.filter(r => r.days > 0).length, not_visited: rows.filter(r => !r.days).length, visits: rows.reduce((n, r) => n + r.days, 0), met: cnt('met'), not_met: cnt('not_met'), excused: cnt('excused') } });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تفاصيل زيارات طالب واحد (شهر محدد أو كل الأشهر)
app.get('/api/talent-attendance/student/:sid', auth(ATT_ROLES), async (req, res) => {
  try {
    const q = { student_id: String(req.params.sid) };
    if (/^\d{4}-\d{2}$/.test(req.query.month || '')) q.date = { $regex: '^' + req.query.month };
    const st = await models['students'].findOne({ student_id: q.student_id }).lean();
    const visits = await TalentVisit.find(q).sort({ date: 1, time: 1 }).lean();
    res.json({ student: st ? { student_id: st.student_id, name: st.name, college: st.college, activity: st.activity } : null, visits: visits.map(visitDto) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تسجيل يدوي (طالب نسي هاتفه، أو تصحيح) — يتجاوز قيد الدوام
app.post('/api/talent-attendance/manual', auth(ATT_ROLES), async (req, res) => {
  try {
    const sid = String(req.body.student_id || '').trim();
    const st = await models['students'].findOne({ student_id: sid }).lean();
    if (!st) return res.status(404).json({ error: 'الرقم الجامعي غير مسجَّل ضمن طلبة التفوق الفني' });
    const p = ammanParts();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : p.date;
    const time = /^\d{2}:\d{2}(:\d{2})?$/.test(req.body.time || '') ? (req.body.time.length === 5 ? req.body.time + ':00' : req.body.time) : p.time;
    const rec = { student_id: sid, name: st.name, college: st.college || '', major: st.major || '', gender: st.gender || '', activity: st.activity, date, day: dayNameOf(date), time, at: new Date().toISOString(), manual: true };
    const r = await TalentVisit.updateOne({ student_id: sid, date }, { $setOnInsert: rec }, { upsert: true });
    if (!r.upsertedCount) return res.status(400).json({ error: 'للطالب زيارة مسجَّلة في هذا اليوم مسبقاً' });
    res.json({ message: 'تم' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/talent-attendance/visit/delete', auth(ATT_ROLES), async (req, res) => {
  try { await TalentVisit.findByIdAndDelete(String(req.body.id || '')); res.json({ message: 'تم' }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// ── عام (بدون دخول): صفحة الطالب ──
app.get('/api/public/talent-attendance/info', async (req, res) => {
  const activity = String(req.query.a || '').trim();
  if (!activity) return res.status(400).json({ error: 'رابط غير صالح' });
  const p = ammanParts();
  res.json({ activity, day: p.day, date: p.date, open_from: ATT_OPEN.slice(0, 5), open_to: ATT_CLOSE.slice(0, 5), within_hours: p.time >= ATT_OPEN && p.time < ATT_CLOSE });
});

app.post('/api/public/talent-attendance/ticket', async (req, res) => {
  try {
    const activity = String(req.body.a || '').trim();
    const cfg = activity && await TalentAttendCfg.findOne({ activity }).lean();
    if (!cfg || !cfg.qr_secret) return res.status(403).json({ error: 'لم تُفتح شاشة الرمز لهذا النشاط بعد' });
    const sent = String(req.body.t || '').trim();
    const b = qrCurrentBucket(ATT_WINDOW_SECONDS);
    if (!sent || ![qrTokenFor(cfg.qr_secret, b), qrTokenFor(cfg.qr_secret, b - 1)].includes(sent))
      return res.status(403).json({ error: '⏱️ انتهت صلاحية الرمز، يرجى مسح الرمز المعروض حالياً على الشاشة مباشرة' });
    const exp = Date.now() + ATT_TICKET_MINUTES * 60 * 1000;
    res.json({ ticket: exp + '.' + qrSignTicket(cfg.qr_secret, 'att:' + activity, exp) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/talent-attendance/check-in', async (req, res) => {
  try {
    const activity = String(req.body.a || '').trim();
    const sid = String(req.body.uni_id || '').trim();
    if (!activity) return res.status(400).json({ error: 'رابط غير صالح' });
    if (!sid) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const cfg = await TalentAttendCfg.findOne({ activity }).lean();
    const [expS, sig] = String(req.body.ticket || '').split('.');
    const exp = Number(expS);
    if (!cfg || !cfg.qr_secret || !exp || exp < Date.now() || sig !== qrSignTicket(cfg.qr_secret, 'att:' + activity, exp))
      return res.status(403).json({ error: '⏱️ انتهت صلاحية الجلسة، يرجى مسح الرمز المعروض على الشاشة من جديد' });
    const p = ammanParts();
    if (p.time < ATT_OPEN || p.time >= ATT_CLOSE)
      return res.status(403).json({ error: `تسجيل الحضور متاح فقط خلال الدوام من ${ATT_OPEN.slice(0,5)} صباحاً حتى ${ATT_CLOSE.slice(0,5)} عصراً` });
    const st = await models['students'].findOne({ student_id: sid, activity }).lean();
    if (!st) return res.status(404).json({ error: 'الرقم الجامعي غير مسجَّل ضمن نشاط «' + activity + '»' });
    const rec = { student_id: sid, name: st.name, college: st.college || '', major: st.major || '', gender: st.gender || '', activity, date: p.date, day: p.day, time: p.time, at: new Date().toISOString() };
    const r = await TalentVisit.updateOne({ student_id: sid, date: p.date }, { $setOnInsert: rec }, { upsert: true });
    if (r.upsertedCount) return res.json({ already: false, name: st.name, time: p.time, day: p.day, date: p.date });
    const prev = await TalentVisit.findOne({ student_id: sid, date: p.date }).lean();
    res.json({ already: true, name: st.name, time: prev ? prev.time : p.time, day: p.day, date: p.date });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ استعلام عام بدون تسجيل دخول: هل الرقم الجامعي مدرج ضمن قائمة المقبولين بنظام التقسيط ══
app.get('/api/public/installment-plan', async (req, res) => {
  try {
    const sid = String(req.query.sid || '').trim();
    if (!sid) return res.status(400).json({ error: 'يرجى إدخال الرقم الجامعي' });
    const doc = await InstallmentPlan.findOne({ university_id: sid }).lean();
    if (!doc) return res.status(404).json({ error: 'رقمك الجامعي غير مدرج ضمن قائمة المقبولين بنظام تقسيط الرسوم الجامعية' });
    res.json({ found: true, university_id: doc.university_id, college: doc.college || '', serial_number: doc.serial_number || '' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sports_excellence/:id', auth(['admin','sports_reviewer']), async (req, res) => {
  try {
    const doc = await SportsApp.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'غير موجود' });
    res.json({ ...doc, id: String(doc._id), _id: String(doc._id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/sports_excellence/:id', auth(['admin','sports_reviewer']), async (req, res) => {
  try {
    const update = { ...req.body, updated_by: req.user.username, updatedAt: new Date() };
    const existing = await SportsApp.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ error: 'الطلب غير موجود' });

    // إعادة احتساب علامة نوع النموذج، ومعالجة تغيير الرقم المرجعي للشهادة (إن حدث) بأمان كامل:
    // تحقق من صحة الشهادة الجديدة ومطابقتها لرقم النموذج، ثم تحرير القديمة واستهلاك الجديدة تلقائياً
    if (update.nomination_type && SPORTS_NOMINATION_NUM_BY_LABEL[update.nomination_type] != null) {
      const num = SPORTS_NOMINATION_NUM_BY_LABEL[update.nomination_type];
      const oldCertRef = (existing.cert_ref_code || '').trim().toUpperCase();
      let refCode = (update.cert_ref_code || '').trim().toUpperCase();
      if (!refCode) refCode = oldCertRef; // لم يُرسَل رقم مرجعي جديد من شاشة التعديل، فيبقى المُخزَّن أصلاً كما هو

      let cert = null;
      if (refCode) {
        cert = await SportsCertificate.findOne({ ref_code: refCode }).lean();
        if (!cert) return res.status(400).json({ error: 'الرقم المرجعي لشهادة النموذج غير صحيح' });
        if (cert.model_number !== num)
          return res.status(400).json({ error: `الرقم المرجعي المُدخَل يخص نموذج رقم (${cert.model_number})، وهذا لا يطابق نوع النموذج المُختار` });

        const certChanged = refCode !== oldCertRef;
        if (certChanged) {
          if (cert.used) return res.status(400).json({ error: 'هذا الرقم المرجعي مُستخدَم مسبقاً في طلب آخر' });
          if (oldCertRef) {
            await SportsCertificate.findOneAndUpdate({ ref_code: oldCertRef }, { used: false, used_in_application_ref: null, used_at: null });
          }
          await SportsCertificate.findByIdAndUpdate(cert._id, { used: true, used_in_application_ref: existing.ref_code, used_at: new Date() });
        }
      }
      const rank = cert?.rank || null;
      const score = computeSportsNominationScore(num, rank);
      if (score != null) update.nomination_score = score;
      update.cert_ref_code = refCode;
    }
    await SportsApp.findByIdAndUpdate(req.params.id, update, { new: true });
    res.json({ message: 'تم التحديث' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/sports_excellence/:id', auth(['admin']), async (req, res) => {
  try {
    const doc = await SportsApp.findByIdAndDelete(req.params.id);
    // عند حذف الطلب، تُعاد الشهادة المرتبطة به (إن وُجدت) إلى حالة "غير مُستخدَمة" تلقائياً
    // حتى يمكن استخدام نفس الرقم المرجعي في طلب جديد لاحقاً
    if (doc?.cert_ref_code) {
      await SportsCertificate.findOneAndUpdate(
        { ref_code: String(doc.cert_ref_code).toUpperCase() },
        { used: false, used_in_application_ref: null, used_at: null }
      );
    }
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ اختبار اللياقة البدنية — واجهة الهاتف (شاشة القياسات الميدانية) ══
// يسمح بنفس صلاحيات اختبار فحص القدرات حالياً (admin + sports_reviewer)
app.get('/api/sports_excellence/fitness/candidates', auth(['admin','sports_reviewer','fitness_coach']), async (req, res) => {
  try {
    const docs = await SportsApp.find({ status: { $in: ['accepted_exam','ability_test_passed','rejected'] } }).lean();
    res.json(docs.map(d => ({
      id: String(d._id), full_name: d.full_name, gender: d.gender, game_types: d.game_types || [],
      seat_number: d.seat_number, status: d.status, ability_test_score: d.ability_test_score != null ? d.ability_test_score : null,
      fitness_measurements: d.fitness_measurements || {},
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sports_excellence/fitness/skills', auth(['admin','sports_reviewer','fitness_coach']), (req, res) => {
  res.json(FITNESS_SKILLS.map(s => ({ key: s.key, label: s.label, unit: s.unit })));
});

app.put('/api/sports_excellence/:id/fitness', auth(['admin','sports_reviewer','fitness_coach']), async (req, res) => {
  try {
    const { skill, value } = req.body;
    const skillDef = FITNESS_SKILLS.find(s => s.key === skill);
    if (!skillDef) return res.status(400).json({ error: 'مهارة غير معروفة' });
    const num = parseFloat(value);
    if (isNaN(num) || num < 0) return res.status(400).json({ error: 'يرجى إدخال رقم صحيح' });

    const doc = await SportsApp.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'الطالب غير موجود' });

    const measurements = { ...(doc.fitness_measurements || {}), [skill]: num };
    const update = { fitness_measurements: measurements, updated_by: req.user.username, updatedAt: new Date() };

    // إن اكتملت المهارات الخمس، تُحسَب العلامة النهائية تلقائياً وتُملأ في نفس حقل "علامة الاختبار" المستخدَم بالإدخال اليدوي،
    // مع تحديد النتيجة (اجتاز/لم يجتاز) حسب حدّ النجاح الحالي في الإعدادات — تماماً كما لو أُدخِلت العلامة يدوياً
    const finalScore = computeFitnessScore(measurements, doc.gender);
    if (finalScore != null) {
      const settings = await SportsSettings.findOne({ key: 'sports_excellence' }).lean();
      const threshold = settings?.ability_test_pass_threshold != null ? settings.ability_test_pass_threshold : 25;
      update.ability_test_score = finalScore;
      update.status = finalScore >= threshold ? 'ability_test_passed' : 'rejected';
    }

    const updated = await SportsApp.findByIdAndUpdate(req.params.id, update, { new: true }).lean();
    res.json({ id: String(updated._id), fitness_measurements: updated.fitness_measurements, ability_test_score: updated.ability_test_score != null ? updated.ability_test_score : null, status: updated.status, completed: finalScore != null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ نماذج شهادات التفوق الرياضي — إدارة داخلية (admin فقط) ══
app.get('/api/sports_certificate', auth(['admin','sports_reviewer']), async (req, res) => {
  try {
    const docs = await SportsCertificate.find({}).sort({ createdAt: -1 }).lean();
    res.json(docs.map(d => ({ ...d, id: String(d._id), _id: String(d._id) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/sports_certificate/:id', auth(['admin']), async (req, res) => {
  try {
    await SportsCertificate.findByIdAndDelete(req.params.id);
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/sports_certificate/:id/release', auth(['admin']), async (req, res) => {
  try {
    await SportsCertificate.findByIdAndUpdate(req.params.id, { used: false, used_in_application_ref: null, used_at: null });
    res.json({ message: 'تم تحرير الشهادة، يمكن استخدامها في طلب جديد الآن' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ نظام حجز الغرف الفندقية — إدارة داخلية (admin فقط) ══
app.get('/api/room_booking/cycles', auth(['admin']), async (req, res) => {
  try {
    const docs = await BookingCycle.find().sort({ createdAt: -1 }).lean();
    res.json(docs.map(d => ({ ...d, id: String(d._id), _id: String(d._id) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/room_booking/cycles', auth(['admin']), async (req, res) => {
  try {
    if (!req.body.activity_id || !req.body.activity_name) return res.status(400).json({ error: 'يرجى اختيار النشاط' });
    const verify_source = req.body.verify_source === 'attended' ? 'attended' : 'all';
    const doc = await BookingCycle.create({ activity_id: req.body.activity_id, activity_name: req.body.activity_name, verify_source, hotels: [], created_by: req.user.username });
    res.json({ id: doc._id, message: 'تم إنشاء دورة الحجز' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/room_booking/cycles/:id', auth(['admin']), async (req, res) => {
  try {
    const doc = await BookingCycle.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'غير موجود' });
    res.json({ ...doc, id: String(doc._id), _id: String(doc._id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تحديث كامل قائمة الفنادق (يشمل إضافة/تعديل فندق أو إعدادات غرفه) — استبدال كامل لمصفوفة hotels
app.put('/api/room_booking/cycles/:id', auth(['admin']), async (req, res) => {
  try {
    if (!Array.isArray(req.body.hotels)) return res.status(400).json({ error: 'بيانات غير صحيحة' });
    const update = { hotels: req.body.hotels, updated_by: req.user.username, updatedAt: new Date() };
    if (req.body.verify_source === 'attended' || req.body.verify_source === 'all') update.verify_source = req.body.verify_source;
    await BookingCycle.findByIdAndUpdate(req.params.id, update);
    res.json({ message: 'تم الحفظ' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/room_booking/cycles/:id', auth(['admin']), async (req, res) => {
  try {
    await BookingCycle.findByIdAndDelete(req.params.id);
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ الدورات التدريبية — إدارة داخلية (admin وeditor) ══
app.get('/api/training_courses', auth(['admin','editor']), async (req, res) => {
  try {
    const docs = await TrainingCourse.find().sort({ createdAt: -1 }).lean();
    res.json(docs.map(d => ({ ...d, id: String(d._id), _id: String(d._id) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/training_courses', auth(['admin','editor']), async (req, res) => {
  try {
    if (!req.body.name || !req.body.cap) return res.status(400).json({ error: 'يرجى إدخال اسم الدورة والحد الأقصى للتسجيل' });
    const doc = await TrainingCourse.create({
      name: req.body.name, organizer: req.body.organizer||'', hours: req.body.hours||'',
      quota_note: req.body.quota_note||'', cap: Number(req.body.cap)||0,
      close_date: req.body.close_date||null, description: req.body.description||'',
      registrants: [], created_by: req.user.username,
    });
    res.json({ id: doc._id, message: 'تم إنشاء الدورة' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/training_courses/:id', auth(['admin','editor']), async (req, res) => {
  try {
    const doc = await TrainingCourse.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'غير موجود' });
    res.json({ ...doc, id: String(doc._id), _id: String(doc._id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/training_courses/:id', auth(['admin','editor']), async (req, res) => {
  try {
    const update = { updated_by: req.user.username, updatedAt: new Date() };
    ['name','organizer','hours','quota_note','cap','close_date','description'].forEach(k => {
      if (req.body[k] !== undefined) update[k] = k==='cap' ? Number(req.body[k]) : req.body[k];
    });
    if (Array.isArray(req.body.registrants)) update.registrants = req.body.registrants;
    await TrainingCourse.findByIdAndUpdate(req.params.id, update);
    res.json({ message: 'تم الحفظ' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/training_courses/:id', auth(['admin','editor']), async (req, res) => {
  try {
    await TrainingCourse.findByIdAndDelete(req.params.id);
    res.json({ message: 'تم الحذف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ تعليمات النشاط — إدارة داخلية (Admin فقط، بنفس تقييد إرسال البريد الجماعي
// لأن نشر تعليمة يُرسل بريداً جماعياً أيضاً). لا CRUD مستقلاً — التعليمات تُقرأ/تُعدَّل
// كجزء من سجل "أسماء المشاركين" نفسه (عبر PUT /api/participants/:id العام،
// بحقلي instructions و instructions_verify_source). المسار الوحيد المخصَّص هنا هو
// النشر (لأنه يُشغِّل إرسال البريد كأثر جانبي، وليس مجرد تعديل بيانات) ══
app.post('/api/participants/:id/post-instruction', auth(['admin']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'السجل غير موجود' });
    const text = (req.body.text || '').trim();
    const link = (req.body.link || '').trim();
    if (!text) return res.status(400).json({ error: 'يرجى كتابة نص التعليمة' });

    const post = { id: genCourseId(), text, link, posted_at: new Date(), posted_by: req.user.username };
    doc.instructions = doc.instructions || [];
    doc.instructions.push(post);
    doc.markModified('instructions');
    await doc.save();

    // إرسال التنبيه البريدي
    let sent = 0, failed = 0;
    try {
      let students = doc.students || [];
      if (doc.instructions_verify_source === 'attended') students = students.filter(s => s.attended);
      students = students.filter(s => (s.email || '').trim());
      const subject = 'تعليمة جديدة — ' + doc.activity;
      const linkLine = link ? `<p><a href="${link}">${link}</a></p>` : '';
      const htmlContent = `<div dir="rtl" style="font-family:Tajawal,Arial,sans-serif;font-size:15px;line-height:1.8;color:#222">
        <p><strong>${doc.activity}</strong></p>
        <p>${text.replace(/\n/g,'<br>')}</p>
        ${linkLine}
      </div>`;
      const results = await Promise.allSettled(students.map(s => sendBrevoEmail(s.email.trim(), s.name, subject, htmlContent)));
      sent = results.filter(r => r.status === 'fulfilled').length;
      failed = results.length - sent;
    } catch(e) { failed = -1; }

    res.json({ message: `تم نشر التعليمة${sent?` وإرسال تنبيه بريدي لـ ${sent} مشارك`:''}${failed>0?` (فشل ${failed})`:''}`, post_id: post.id, sent, failed });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ النظام المالي — تسجيل دفعة (فردية أو جماعية بسند واحد) لطلبة مسجَّلين بالفعل في النشاط ══
app.post('/api/participants/:id/pay', auth(['admin']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'السجل غير موجود' });
    const payerName = (req.body.payer_name || '').trim();
    const method = req.body.payment_method === 'cliq' ? 'cliq' : 'cash';
    const uniIds = Array.isArray(req.body.student_ids) ? req.body.student_ids.map(x => String(x).trim()).filter(Boolean) : [];
    if (!payerName) return res.status(400).json({ error: 'يرجى إدخال اسم من قام بالدفع' });
    if (!uniIds.length) return res.status(400).json({ error: 'يرجى اختيار طالب واحد على الأقل' });
    const feeAmount = Number(doc.fee_amount) || 0;
    if (!feeAmount) return res.status(400).json({ error: 'يرجى تحديد رسوم النشاط أولاً' });

    const students = doc.students || [];
    const covered = [];
    for (const uid of uniIds) {
      const idx = students.findIndex(s => (s.id||'').trim() === uid);
      if (idx === -1) return res.status(404).json({ error: `الرقم الجامعي ${uid} غير مسجَّل ضمن هذا النشاط` });
      if (students[idx].payment_status === 'paid') return res.status(400).json({ error: `${students[idx].name} مدفوع بالفعل` });
      covered.push({ idx, uni_id: uid, name: students[idx].name });
    }

    const receipt_no = await nextReceiptNo();
    const total_amount = feeAmount * covered.length;
    const receipt = await PaymentReceipt.create({
      receipt_no, activity_id: String(doc._id), activity_name: doc.activity,
      payer_name: payerName, payment_method: method, fee_amount: feeAmount, total_amount,
      students: covered.map(c => ({ uni_id: c.uni_id, name: c.name })),
      created_by: req.user.username,
    });

    const now = new Date();
    covered.forEach(c => {
      students[c.idx].payment_status = 'paid';
      students[c.idx].payment_amount = feeAmount;
      students[c.idx].payment_method = method;
      students[c.idx].receipt_no = receipt_no;
      students[c.idx].paid_by = payerName;
      students[c.idx].paid_at = now;
      // مسح أي بيانات استرجاع سابقة إن دفع الطالب من جديد بعد استرجاع سابق، لتفادي بقاء بيانات قديمة مضلِّلة
      delete students[c.idx].refund_amount;
      delete students[c.idx].refund_reason;
      delete students[c.idx].refund_at;
      delete students[c.idx].refund_by;
    });
    doc.students = students;
    doc.markModified('students');
    await doc.save();

    res.json({ message: `تم تسجيل الدفع بنجاح — سند رقم ${receipt_no}`, receipt_no, receipt_id: receipt._id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/participants/:id/refund', auth(['admin']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'السجل غير موجود' });
    const uniId = (req.body.id || '').trim();
    const refundAmount = Number(req.body.refund_amount);
    const reason = (req.body.reason || '').trim();
    if (!uniId) return res.status(400).json({ error: 'بيانات ناقصة' });
    if (isNaN(refundAmount) || refundAmount < 0) return res.status(400).json({ error: 'يرجى إدخال مبلغ استرجاع صحيح' });
    const students = doc.students || [];
    const idx = students.findIndex(s => (s.id||'').trim() === uniId);
    if (idx === -1) return res.status(404).json({ error: 'الطالب غير موجود ضمن هذا النشاط' });
    if (students[idx].payment_status !== 'paid') return res.status(400).json({ error: 'هذا الطالب ليس في حالة "مدفوع"' });
    students[idx].payment_status = 'refunded';
    students[idx].refund_amount = refundAmount;
    students[idx].refund_reason = reason;
    students[idx].refund_at = new Date();
    students[idx].refund_by = req.user.username;
    doc.students = students;
    doc.markModified('students');
    await doc.save();
    res.json({ message: 'تم تسجيل الاسترجاع بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/payment_receipts/:receiptNo', auth(['admin']), async (req, res) => {
  try {
    const r = await PaymentReceipt.findOne({ receipt_no: Number(req.params.receiptNo) }).lean();
    if (!r) return res.status(404).json({ error: 'السند غير موجود' });
    res.json({ ...r, id: String(r._id) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// إزالة نشاط بالكامل من تتبّع النظام المالي (إلغاء الرسوم وأي بيانات دفع/استرجاع مرتبطة
// بطلبته) — لا يحذف سجل "أسماء المشاركين" نفسه، ولا سندات القبض الصادرة فعلياً (تبقى
// كسجل تدقيق دائم رغم أن النشاط لن يظهر بعد الآن في شاشة النظام المالي)
app.post('/api/participants/:id/finance/reset', auth(['admin']), async (req, res) => {
  try {
    const doc = await models['participants'].findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'السجل غير موجود' });
    const fields = ['payment_status','payment_amount','payment_method','receipt_no','paid_by','paid_at','refund_amount','refund_reason','refund_at','refund_by'];
    const students = (doc.students || []).map(s => {
      const copy = { ...s };
      fields.forEach(f => delete copy[f]);
      return copy;
    });
    await models['participants'].findByIdAndUpdate(req.params.id, { $set: { students }, $unset: { fee_amount: '' } });
    res.json({ message: 'تم إلغاء تتبّع النظام المالي لهذا النشاط' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ CRUD لجميع الجداول ══
TABLES.forEach(table => {
  const Model = models[table];

  app.get(`/api/${table}`, auth(), async (req, res) => {
    try {
      let query = {};
      const { q, activity, college, gender, status } = req.query;
      if (activity) query.activity = activity;
      if (college)  query.college  = college;
      if (gender)   query.gender   = gender;
      if (status)   query.status   = status;
      if (req.query.from || req.query.to) {
        query['$or'] = [
          { date:      { ...(req.query.from?{$gte:req.query.from}:{}), ...(req.query.to?{$lte:req.query.to}:{}) } },
          { join_date: { ...(req.query.from?{$gte:req.query.from}:{}), ...(req.query.to?{$lte:req.query.to}:{}) } },
          { ach_date:  { ...(req.query.from?{$gte:req.query.from}:{}), ...(req.query.to?{$lte:req.query.to}:{}) } },
        ];
      }
      let docs = await Model.find(query).sort({ createdAt: -1 }).lean();
      if (q) {
        const ql = q.toLowerCase();
        docs = docs.filter(d => JSON.stringify(d).toLowerCase().includes(ql));
      }
      res.json(docs.map(d => ({ ...d, id: String(d._id), _id: String(d._id) })));
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  app.get(`/api/${table}/:id`, auth(), async (req, res) => {
    try {
      const doc = await Model.findById(req.params.id).lean();
      if (!doc) return res.status(404).json({ error: 'غير موجود' });
      res.json({ ...doc, id: String(doc._id), _id: String(doc._id) });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  const postRoles = ['activity_requests','announcements'].includes(table) ? ['admin','editor','coordinator','manager'] : ['admin','editor'];
  app.post(`/api/${table}`, auth(postRoles), async (req, res) => {
    try {
      const body = { ...req.body };
      if (table === 'activity_requests') {
        if (!body.ref_code) body.ref_code = genRefCode();
        if (!body.status) body.status = 'pending';
      }
      const doc = await Model.create({ ...body, created_by: req.user.username });
      res.json({ id: doc._id, ref_code: doc.ref_code, message: 'تم الحفظ بنجاح' });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  const AR_QUALITY = ['student_activities','student_activities_external','participants'];
  const putRoles = AR_QUALITY.includes(table) ? ['admin','editor','coordinator','manager'] : ['admin','editor'];
  app.put(`/api/${table}/:id`, auth(putRoles), async (req, res) => {
    try {
      const existing = await Model.findById(req.params.id);
      if (AR_QUALITY.includes(table) && ['coordinator','manager'].includes(req.user.role) && req.user.department) {
        if (existing && existing.organizer && existing.organizer !== req.user.department)
          return res.status(403).json({ error: 'هذا السجل لا يتبع الجهة المرتبطة بحسابك' });
      }
      if (HISTORY_TABLES.includes(table) && existing) {
        await RecordHistory.create({ table, record_id: req.params.id, snapshot: existing.toObject(), action: 'update', changed_by: req.user.username });
      }
      await Model.findByIdAndUpdate(req.params.id,
        { ...req.body, updated_by: req.user.username, updatedAt: new Date() },
        { new: true }
      );
      res.json({ message: 'تم التحديث' });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });

  app.delete(`/api/${table}/:id`, auth(['admin']), async (req, res) => {
    try {
      if (HISTORY_TABLES.includes(table)) {
        const existingForHistory = await Model.findById(req.params.id);
        if (existingForHistory) {
          await RecordHistory.create({ table, record_id: req.params.id, snapshot: existingForHistory.toObject(), action: 'delete', changed_by: req.user.username });
        }
      }
      const deleted = await Model.findByIdAndDelete(req.params.id);
      // ══ حذف تسلسلي (Cascade Delete): عند حذف طلب نشاط أو سجل جودة نشاط،
      // تُحذف تلقائياً سجلات «أسماء المشاركين» و«استبانة تقييم الفعالية» و«الإعلان المُرحَّل» و«حجز القاعة» المرتبطة
      // بنفس النشاط (عبر request_id المشترك) — فيتوقف رابط التسجيل ورابط الاستبانة فوراً ويُحذف الإعلان وحجز القاعة.
      if (deleted && ['activity_requests','student_activities','student_activities_external'].includes(table)) {
        // معرّف الطلب الأصلي: للسجل في activity_requests هو _id نفسه، ولبقية الجداول هو حقل request_id
        const reqId = table === 'activity_requests' ? String(deleted._id) : (deleted.request_id || null);
        if (reqId) {
          await models['participants'].deleteMany({ request_id: reqId });
          await models['activity_evaluations'].deleteMany({ request_id: reqId });
          await models['announcements'].deleteMany({ request_id: reqId });
          await models['hall_bookings'].deleteMany({ request_id: reqId });
          // عند حذف الطلب الأصلي نفسه، تُحذف أيضاً سجلات الجودة المُرحَّلة منه
          if (table === 'activity_requests') {
            await models['student_activities'].deleteMany({ request_id: reqId });
            await models['student_activities_external'].deleteMany({ request_id: reqId });
          }
        }
      }
      res.json({ message: 'تم الحذف' });
    } catch(e) { res.status(500).json({ error: e.message }); }
  });
});

// ══ السجل التاريخي: عرض النسخ السابقة لسجل مُعيّن (قبل كل تعديل/حذف) ══
app.get('/api/record-history/:table/:recordId', auth(), async (req, res) => {
  try {
    const { table, recordId } = req.params;
    if (!HISTORY_TABLES.includes(table)) return res.json([]);
    const rows = await RecordHistory.find({ table, record_id: recordId }).sort({ changed_at: -1 }).limit(30).lean();
    res.json(rows.map(r => ({ id: String(r._id), action: r.action, changed_by: r.changed_by, changed_at: r.changed_at, snapshot: r.snapshot })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ استرجاع نسخة سابقة من السجل التاريخي ══
app.post('/api/record-history/:historyId/restore', auth(), async (req, res) => {
  try {
    const hist = await RecordHistory.findById(req.params.historyId).lean();
    if (!hist) return res.status(404).json({ error: 'النسخة غير موجودة' });
    if (!HISTORY_TABLES.includes(hist.table)) return res.status(400).json({ error: 'هذا الجدول لا يدعم الاسترجاع' });
    if (req.user.role==='manager' || req.user.role==='coordinator') {
      // نفس قيد الجهة المطبَّق على التعديل العادي
      if (req.user.department && hist.snapshot.organizer && hist.snapshot.organizer !== req.user.department)
        return res.status(403).json({ error: 'هذا السجل لا يتبع الجهة المرتبطة بحسابك' });
    } else if (!['admin','editor'].includes(req.user.role)) {
      return res.status(403).json({ error: 'غير مصرَّح لك بهذا الإجراء' });
    }
    const Model = models[hist.table];
    const { _id, __v, createdAt, updatedAt, ...data } = hist.snapshot;
    const existing = await Model.findById(hist.record_id);
    if (existing) {
      // حفظ نسخة من الحالة الحالية أيضاً قبل الاسترجاع، حتى يمكن التراجع عن الاسترجاع نفسه إن لزم
      await RecordHistory.create({ table: hist.table, record_id: hist.record_id, snapshot: existing.toObject(), action: 'update', changed_by: req.user.username });
      await Model.findByIdAndUpdate(hist.record_id, { ...data, updated_by: req.user.username, updatedAt: new Date() });
    } else {
      await Model.create({ ...data, _id: hist.record_id, updated_by: req.user.username });
    }
    res.json({ message: 'تم استرجاع النسخة بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/activity_requests/:id/send-logistics', auth(['dean','admin']), async (req, res) => {
  try {
    const Model = models['activity_requests'];
    const doc = await Model.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'الطلب غير موجود' });
    if ((doc.status||'pending') !== 'awaiting_dean') return res.status(400).json({ error: 'هذا الإجراء متاح فقط أثناء مرحلة اعتماد العميد' });
    const places = Array.isArray(doc.svc_places) ? doc.svc_places : [];
    const needsFacilities = places.some(p => FACILITIES_PLACES.includes(p));
    const needsSports = places.some(p => SPORTS_PLACES.includes(p));
    if (!needsFacilities && !needsSports) return res.status(400).json({ error: 'لم يُطلَب أي مكان يحتاج موافقة ضمن هذا الطلب' });
    const now = new Date().toISOString();
    const update = {};
    if (needsFacilities) { update.facilities_review_status = 'pending'; update.facilities_review_sent_by = req.user.fullName; update.facilities_review_sent_at = now; update.facilities_review_by=''; update.facilities_review_at=''; update.facilities_review_note=''; }
    if (needsSports) { update.sports_review_status = 'pending'; update.sports_review_sent_by = req.user.fullName; update.sports_review_sent_at = now; update.sports_review_by=''; update.sports_review_at=''; update.sports_review_note=''; }
    await Model.findByIdAndUpdate(doc._id, update);
    res.json({ message: 'تم تحويل طلب الخدمات اللوجستية للجهات المعنية' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// دالة مشتركة: موافقة/رفض مدير دائرة على الأماكن الخاصة بدائرته ضمن طلب مُحال إليه
async function logisticsDecision(req, res, { dept, places, statusField, byField, atField, noteField, bookingIdsField }) {
  try {
    if (req.user.role==='manager' && req.user.department !== dept)
      return res.status(403).json({ error: `هذا الإجراء مخصص لمدير ${dept} فقط` });
    const Model = models['activity_requests'];
    const doc = await Model.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'الطلب غير موجود' });
    if (doc[statusField] !== 'pending') return res.status(400).json({ error: 'لا يوجد طلب بانتظار ردّك لهذا النشاط' });
    const { action, note } = req.body;
    const now = new Date().toISOString();
    if (action === 'approve') {
      const myPlaces = (doc.svc_places||[]).filter(p => places.includes(p));
      const bookingIds = [];
      for (const place of myPlaces) {
        const booking = await models['hall_bookings'].create({
          hall: place, day: weekdayNameFromDate(doc.activity_date), date: doc.activity_date || '',
          time_from: doc.time_from || '', time_to: doc.time_to || '', purpose: doc.title || '', supervisor: [doc.supervisor].concat((doc.get('extra_supervisors')||[]).map(x=>x&&x.name)).filter(Boolean).join('، '),
          confirmed: false, request_id: String(doc._id), created_by: req.user.username,
          source: `محجوز مبدئياً بانتظار الاعتماد النهائي للنشاط — ${doc.title}`
        });
        bookingIds.push(String(booking._id));
      }
      await Model.findByIdAndUpdate(doc._id, { [statusField]:'approved', [byField]:req.user.fullName, [atField]:now, [noteField]:note||'', [bookingIdsField]:bookingIds });
      return res.json({ message: 'تمت الموافقة على الأماكن المطلوبة، وتم إنشاء حجز مبدئي بانتظار اعتماد العميد النهائي' });
    }
    if (action === 'reject') {
      await Model.findByIdAndUpdate(doc._id, { [statusField]:'rejected', [byField]:req.user.fullName, [atField]:now, [noteField]:note||'' });
      return res.json({ message: 'تم إرسال الرفض للعميد' });
    }
    return res.status(400).json({ error: 'إجراء غير معروف' });
  } catch(e) { res.status(500).json({ error: e.message }); }
}

// ══ مدير دائرة الخدمات الفنية والتطوير: موافقة/رفض الأماكن الخاصة بدائرته ══
app.post('/api/activity_requests/:id/facilities-decision', auth(['manager','admin']), (req, res) =>
  logisticsDecision(req, res, { dept: FACILITIES_DEPT, places: FACILITIES_PLACES, statusField:'facilities_review_status', byField:'facilities_review_by', atField:'facilities_review_at', noteField:'facilities_review_note', bookingIdsField:'facilities_booking_ids' })
);

// ══ مدير دائرة النشاطات الرياضية: موافقة/رفض الأماكن الخاصة بدائرته ══
app.post('/api/activity_requests/:id/sports-decision', auth(['manager','admin']), (req, res) =>
  logisticsDecision(req, res, { dept: SPORTS_DEPT, places: SPORTS_PLACES, statusField:'sports_review_status', byField:'sports_review_by', atField:'sports_review_at', noteField:'sports_review_note', bookingIdsField:'sports_booking_ids' })
);

// ══ مسار قرارات طلب إقامة النشاط (منسّق ← مدير ← عميد) ══
app.post('/api/activity_requests/:id/decision', auth(), async (req, res) => {
  try {
    const Model = models['activity_requests'];
    const doc = await Model.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'الطلب غير موجود' });
    const { action, note, categories } = req.body;
    const role = req.user.role;
    const status = doc.status || 'pending';
    const now = new Date().toISOString();

    // اعتماد مباشر من مدير النظام (تجاوز كل المراحل)
    if (action === 'admin_approve') {
      if (role !== 'admin') return res.status(403).json({ error: 'هذا الإجراء مخصص لمدير النظام فقط' });
      if (['approved','rejected'].includes(status)) return res.status(400).json({ error: 'الطلب منتهي بالفعل' });
      if (!Array.isArray(categories) || !categories.length) return res.status(400).json({ error: 'يرجى اختيار تصنيف واحد على الأقل' });
      await Model.findByIdAndUpdate(doc._id, {
        status: 'approved', approved_by: req.user.fullName, approved_at: now,
        approval_note: note || '', categories, admin_override: true
      });
      const participantsDoc1 = await models['participants'].create({ ...buildParticipantsRecordFromRequest(doc), created_by: req.user.username });
      await models[doc.submitted_via==='public_link'?'student_activities_external':'student_activities'].create({ ...buildActivityRecordFromRequest(doc, categories), created_by: req.user.username, attached_participant_id: String(participantsDoc1._id) });
      await models['activity_evaluations'].create({ ...buildEvalRecordFromRequest(doc), created_by: req.user.username });
      return res.json({ message: 'تم الاعتماد المباشر بنجاح' });
    }

    if (status === 'pending') {
      if (!['coordinator','admin'].includes(role)) return res.status(403).json({ error: 'هذا الإجراء مخصص لمنسّق الفعالية فقط' });
      if (role==='coordinator' && req.user.department && doc.organizer !== req.user.department)
        return res.status(403).json({ error: 'هذا الطلب لا يتبع الجهة المنظمة المرتبطة بحسابك' });
      if (action === 'forward') {
        await Model.findByIdAndUpdate(doc._id, {
          status: 'awaiting_manager', coordinator_by: req.user.fullName, coordinator_at: now,
          manager_return_note: '', manager_return_by: '', manager_return_at: ''
        });
        return res.json({ message: 'تم تمرير الطلب إلى المدير' });
      }
      if (action === 'reject') {
        await Model.findByIdAndUpdate(doc._id, { status: 'rejected', rejected_by: req.user.fullName, rejected_at: now, rejection_note: note || '', rejected_stage: 'coordinator' });
        return res.json({ message: 'تم رفض الطلب' });
      }
      return res.status(400).json({ error: 'إجراء غير معروف' });
    }

    if (status === 'awaiting_manager') {
      if (!['manager','admin'].includes(role)) return res.status(403).json({ error: 'هذا الإجراء مخصص للمدير فقط' });
      if (role==='manager' && req.user.department && doc.organizer !== req.user.department)
        return res.status(403).json({ error: 'هذا الطلب لا يتبع الجهة المنظمة المرتبطة بحسابك' });
      if (action === 'forward') {
        await Model.findByIdAndUpdate(doc._id, {
          status: 'awaiting_dean', manager_by: req.user.fullName, manager_at: now,
          dean_return_note: '', dean_return_by: '', dean_return_at: ''
        });
        return res.json({ message: 'تمت الموافقة وتمرير الطلب إلى العميد' });
      }
      if (action === 'return') {
        await Model.findByIdAndUpdate(doc._id, {
          status: 'pending', manager_return_by: req.user.fullName, manager_return_at: now, manager_return_note: note || '',
          dean_return_note: '', dean_return_by: '', dean_return_at: ''
        });
        return res.json({ message: 'تم إرجاع الطلب إلى منسّق الفعالية لإجراء التعديل' });
      }
      if (action === 'reject') {
        await Model.findByIdAndUpdate(doc._id, { status: 'rejected', rejected_by: req.user.fullName, rejected_at: now, rejection_note: note || '', rejected_stage: 'manager' });
        return res.json({ message: 'تم رفض الطلب نهائياً' });
      }
      return res.status(400).json({ error: 'إجراء غير معروف' });
    }

    if (status === 'awaiting_dean') {
      if (!['dean','admin'].includes(role)) return res.status(403).json({ error: 'هذا الإجراء مخصص للعميد فقط' });
      const allBookingIds = [...(doc.facilities_booking_ids||[]), ...(doc.sports_booking_ids||[])];
      if (action === 'approve') {
        if (!Array.isArray(categories) || !categories.length) return res.status(400).json({ error: 'يرجى اختيار تصنيف واحد على الأقل' });
        await Model.findByIdAndUpdate(doc._id, { status: 'approved', approved_by: req.user.fullName, approved_at: now, approval_note: note || '', categories });
        const participantsDoc2 = await models['participants'].create({ ...buildParticipantsRecordFromRequest(doc), created_by: req.user.username });
        await models[doc.submitted_via==='public_link'?'student_activities_external':'student_activities'].create({ ...buildActivityRecordFromRequest(doc, categories), created_by: req.user.username, attached_participant_id: String(participantsDoc2._id) });
        await models['activity_evaluations'].create({ ...buildEvalRecordFromRequest(doc), created_by: req.user.username });
        // تأكيد كل الحجوزات المبدئية للأماكن (إن وُجدت) بعد الاعتماد النهائي
        for (const bId of allBookingIds) {
          await models['hall_bookings'].findByIdAndUpdate(bId, { confirmed: true, source: `تم تأكيد الحجز — النشاط معتمَد نهائياً — ${doc.title}` });
        }
        return res.json({ message: 'تم الاعتماد النهائي بنجاح' });
      }
      if (action === 'final_reject') {
        // إلغاء كل الحجوزات المبدئية للأماكن (إن وُجدت) لأن الطلب رُفض نهائياً
        for (const bId of allBookingIds) { await models['hall_bookings'].findByIdAndDelete(bId); }
        await Model.findByIdAndUpdate(doc._id, {
          status: 'rejected', rejected_by: req.user.fullName, rejected_at: now, rejection_note: note || '', rejected_stage: 'dean',
          facilities_booking_ids: [], facilities_review_status: '', facilities_review_by: '', facilities_review_at: '', facilities_review_note: '',
          sports_booking_ids: [], sports_review_status: '', sports_review_by: '', sports_review_at: '', sports_review_note: ''
        });
        return res.json({ message: 'تم رفض الطلب نهائياً' });
      }
      if (action === 'reject') {
        // إلغاء كل الحجوزات المبدئية للأماكن (إن وُجدت) لأن الطلب عاد خطوة للخلف ويحتاج مراجعة من جديد
        for (const bId of allBookingIds) { await models['hall_bookings'].findByIdAndDelete(bId); }
        await Model.findByIdAndUpdate(doc._id, {
          status: 'awaiting_manager', dean_return_by: req.user.fullName, dean_return_at: now, dean_return_note: note || '',
          facilities_booking_ids: [], facilities_review_status: '', facilities_review_by: '', facilities_review_at: '', facilities_review_note: '', facilities_review_sent_by: '', facilities_review_sent_at: '',
          sports_booking_ids: [], sports_review_status: '', sports_review_by: '', sports_review_at: '', sports_review_note: '', sports_review_sent_by: '', sports_review_sent_at: ''
        });
        return res.json({ message: 'تم إرجاع الطلب إلى المدير' });
      }
      return res.status(400).json({ error: 'إجراء غير معروف' });
    }

    if (status === 'rejected' && action === 'reopen') {
      if (!['coordinator','admin'].includes(role)) return res.status(403).json({ error: 'إعادة الفتح مخصصة لمنسّق الفعالية فقط' });
      if (role==='coordinator' && req.user.department && doc.organizer !== req.user.department)
        return res.status(403).json({ error: 'هذا الطلب لا يتبع الجهة المنظمة المرتبطة بحسابك' });
      await Model.findByIdAndUpdate(doc._id, {
        status: 'pending',
        rejected_by: '', rejected_at: '', rejection_note: '', rejected_stage: '',
        reopened_by: req.user.fullName, reopened_at: now
      });
      return res.json({ message: 'تمت إعادة فتح الطلب — يمكنك الآن تعديل بياناته وتمريره من جديد' });
    }

    return res.status(400).json({ error: 'الحالة الحالية للطلب لا تسمح بأي إجراء' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ تعديل بيانات طلب النشاط (مسموح فقط للمنسّق/المدير أثناء مرحلتهما لإجراء تصحيح) ══
const AR_EDITABLE_FIELDS = [
  'type','title','ad_title','description','goals','audience','cost','organizer',
  'student_name','student_id','phone','college','submit_date',
  'activity_date','time_from','time_to','location',
  'svc_places','svc_activity_point','svc_community_service','svc_security','svc_other',
  'supervisor','sup_college','sup_phone','extra_supervisors','guests','ext_name','ext_people'
];
app.post('/api/activity_requests/:id/edit-content', auth(), async (req, res) => {
  try {
    const Model = models['activity_requests'];
    const doc = await Model.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'الطلب غير موجود' });
    const role = req.user.role;
    const status = doc.status || 'pending';
    if (status === 'pending' && !['coordinator','admin'].includes(role))
      return res.status(403).json({ error: 'التعديل في هذه المرحلة مخصص لمنسّق الفعالية فقط' });
    if (status === 'pending' && role==='coordinator' && req.user.department && doc.organizer !== req.user.department)
      return res.status(403).json({ error: 'هذا الطلب لا يتبع الجهة المنظمة المرتبطة بحسابك' });
    if (status === 'awaiting_manager' && !['manager','admin'].includes(role))
      return res.status(403).json({ error: 'التعديل في هذه المرحلة مخصص للمدير فقط' });
    if (status === 'awaiting_manager' && role==='manager' && req.user.department && doc.organizer !== req.user.department)
      return res.status(403).json({ error: 'هذا الطلب لا يتبع الجهة المنظمة المرتبطة بحسابك' });
    if (!['pending','awaiting_manager'].includes(status) && role !== 'admin')
      return res.status(403).json({ error: 'لا يمكن تعديل بيانات الطلب في هذه المرحلة' });

    const update = {};
    AR_EDITABLE_FIELDS.forEach(f => { if (req.body[f] !== undefined) update[f] = req.body[f]; });
    if (!update.title) return res.status(400).json({ error: 'يرجى ملء عنوان الفعالية' });
    await Model.findByIdAndUpdate(doc._id, update);
    res.json({ message: 'تم حفظ التعديلات بنجاح' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/track', async (req, res) => {
  try {
    const { ref, sid } = req.query;
    if (!ref || !sid) return res.status(400).json({ error: 'يرجى إدخال الرقم المرجعي والرقم الجامعي' });
    const doc = await models['activity_requests'].findOne({
      ref_code: String(ref).trim().toUpperCase(),
      student_id: String(sid).trim()
    }).lean();
    if (!doc) return res.status(404).json({ error: 'لم يتم العثور على طلب مطابق. تأكد من الرقم المرجعي والرقم الجامعي' });
    const labels = {
      pending: 'قيد مراجعة منسّق الفعالية',
      awaiting_manager: 'قيد مراجعة المدير',
      awaiting_dean: 'قيد اعتماد العميد',
      approved: 'تم الاعتماد النهائي ✅',
      rejected: 'تم رفض الطلب ❌'
    };
    const status = doc.status || 'pending';
    res.json({
      title: doc.title, activity_date: doc.activity_date, submit_date: doc.submit_date,
      status, status_label: labels[status] || status,
      rejection_note: status === 'rejected' ? (doc.rejection_note || '') : '',
      dean_return_note: status === 'awaiting_manager' ? (doc.dean_return_note || '') : ''
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ إحصائيات ══
app.get('/api/stats', auth(), async (req, res) => {
  try {
    const stats = {};
    await Promise.all(TABLES.map(async t => {
      stats[t] = await models[t].countDocuments();
    }));
    const pendingQuery = { status: { $in: ['pending','awaiting_manager','awaiting_dean'] } };
    if (['coordinator','manager'].includes(req.user.role) && req.user.department) pendingQuery.organizer = req.user.department;
    stats.pending_requests = await models['activity_requests'].countDocuments(pendingQuery);
    const Q = ['student_activities','student_activities_external','community_svc'];
    let incomplete = 0;
    const incQuery = {
      source: { $exists: true, $ne: null, $ne: '' },
      $or: [{ completed: { $exists: false } }, { completed: false }]
    };
    if (['coordinator','manager'].includes(req.user.role) && req.user.department) incQuery.organizer = req.user.department;
    await Promise.all(Q.map(async t => {
      incomplete += await models[t].countDocuments(incQuery);
    }));
    stats.incomplete = incomplete;
    res.json(stats);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ إحصائيات لكل جهة/دائرة (تظهر للجميع في لوحة التحكم الرئيسية) ══
app.get('/api/dept-stats', auth(), async (req, res) => {
  try {
    const result = {};
    DEANSHIP_DEPTS.forEach(d => { result[d] = { pending: 0, incomplete: 0, activities: 0, activities_external: 0 }; });

    const pendingAgg = await models['activity_requests'].aggregate([
      { $match: { status: { $in: ['pending', 'awaiting_manager', 'awaiting_dean'] } } },
      { $group: { _id: '$organizer', count: { $sum: 1 } } }
    ]);
    pendingAgg.forEach(r => { if (result[r._id]) result[r._id].pending = r.count; });

    const actAgg = await models['student_activities'].aggregate([
      { $group: { _id: '$organizer', count: { $sum: 1 } } }
    ]);
    actAgg.forEach(r => { if (result[r._id]) result[r._id].activities = r.count; });

    const actExtAgg = await models['student_activities_external'].aggregate([
      { $group: { _id: '$organizer', count: { $sum: 1 } } }
    ]);
    actExtAgg.forEach(r => { if (result[r._id]) result[r._id].activities_external = r.count; });

    const INC_TABLES = ['student_activities', 'student_activities_external'];
    await Promise.all(INC_TABLES.map(async t => {
      const agg = await models[t].aggregate([
        { $match: {
          source: { $exists: true, $ne: null, $ne: '' },
          $or: [{ completed: { $exists: false } }, { completed: false }]
        } },
        { $group: { _id: '$organizer', count: { $sum: 1 } } }
      ]);
      agg.forEach(r => { if (result[r._id]) result[r._id].incomplete += r.count; });
    }));

    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ الطلبات غير المكتملة ══
app.get('/api/incomplete', auth(), async (req, res) => {
  try {
    const Q = ['student_activities','student_activities_external','community_svc'];
    const result = [];
    await Promise.all(Q.map(async t => {
      const docs = await models[t].find({ 
      source: { $exists: true, $ne: null, $ne: '' }, 
      $or: [{ completed: { $exists: false } }, { completed: false }] 
    }).lean();
      docs.forEach(d => result.push({ ...d, id: String(d._id), _id: String(d._id), _table: t }));
    }));
    result.sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ تصدير CSV ══
app.get('/api/export/:table', auth(), async (req, res) => {
  try {
    const Model = models[req.params.table];
    if (!Model) return res.status(404).json({ error: 'جدول غير موجود' });
    const rows = await Model.find().lean();
    if (!rows.length) return res.status(400).json({ error: 'لا توجد بيانات' });
    const skip = ['_id','__v','password'];
    const headers = Object.keys(rows[0]).filter(k => !skip.includes(k));
    const csv = [
      headers.join(','),
      ...rows.map(r => headers.map(h => `"${String(r[h]||'').replace(/"/g,'""')}"`).join(','))
    ].join('\n');
    res.setHeader('Content-Type', 'text/csv;charset=utf-8');
    res.setHeader('Content-Disposition', `attachment;filename=${req.params.table}.csv`);
    res.send('\uFEFF' + csv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ الأرشفة السنوية: تصدير نسخة كاملة من كل بيانات النظام (بدون حسابات المستخدمين) ══
// يبحث عن سجل استبانة تقييم الفعالية المرتبط بنفس طلب النشاط الأصلي (لعرض بطاقة الرابط الفورية في شاشة الأنشطة الطلابية)
app.get('/api/eval-by-request/:requestId', auth(), async (req, res) => {
  try {
    const doc = await models['activity_evaluations'].findOne({ request_id: req.params.requestId }).lean();
    if (!doc) return res.json(null);
    res.json({ id: doc._id, activity: doc.activity, date: doc.date, organizer: doc.organizer, responses: doc.responses || [] });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// يبحث عن سجل أسماء المشاركين المرتبط بنفس طلب النشاط الأصلي (لتوليد رابط/QR التسجيل من بوابة الطلبات غير المكتملة)
app.get('/api/participants-by-request/:requestId', auth(), async (req, res) => {
  try {
    const doc = await models['participants'].findOne({ request_id: req.params.requestId }).lean();
    if (!doc) return res.json(null);
    res.json({ id: doc._id, activity: doc.activity, date: doc.date, organizer: doc.organizer, count: (doc.students||[]).length, cap: doc.max_capacity || null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/export-archive', auth(['admin']), async (req, res) => {
  try {
    const dump = {};
    for (const t of TABLES) {
      dump[t] = await models[t].find({}).lean();
    }
    const payload = {
      system: 'نظام عمادة شؤون الطلبة — الجامعة الأردنية',
      exported_at: new Date().toISOString(),
      exported_by: req.user.fullName || req.user.username,
      tables: dump,
    };
    const filename = `ju-dsa-archive-${new Date().toISOString().slice(0,10)}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(payload, null, 2));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══ الأرشفة السنوية: مسح كل بيانات الأنشطة والبدء بعام دراسي جديد (حسابات المستخدمين لا تُمَس) ══
// حقل التاريخ المعتمَد لكل جدول عند الفلترة الزمنية أثناء المسح الانتقائي (null = لا يوجد حقل تاريخ مناسب)
const RESET_DATE_FIELD = {
  activity_requests: 'activity_date',
  announcements: 'date', hall_bookings: 'date', participants: 'date',
  committees: 'date', meeting_invites: 'date', meeting_minutes: 'date',
  governance: 'date', student_activities: 'date', student_activities_external: 'date',
  student_honors: 'date', staff_committees: 'date', staff_training: 'date',
  staff_innovation: 'date', staff_honors: 'date', uni_committees: 'date', community_svc: 'date',
  students: null, achievements: null,
  workshops: null, initiatives: null, external_acts: null, competitions: null,
  awareness: null, expert_acts: null, environment: null, dialogues: null, campaigns: null,
  talent_excellence: 'createdAt', sports_excellence: 'createdAt',
};
// جدولا التفوق الفني/الرياضي مستقلان تماماً عن TABLES/models العام (لهما موديل ومسارات API خاصة) —
// نُدرجهما هنا صراحةً لدعم أرشفتهما/حذفهما الانتقائي بنفس آلية بقية الجداول
const RESET_EXTRA_MODELS = { talent_excellence: () => TalentApp, sports_excellence: () => SportsApp };

app.post('/api/admin/reset-data', auth(['admin']), async (req, res) => {
  try {
    if (req.body.confirm !== 'نعم متأكد من الحذف')
      return res.status(400).json({ error: 'نص التأكيد غير مطابق' });

    // الجداول المطلوب حذفها: إن أُرسلت قائمة محدَّدة نستخدمها (بعد التحقق أنها ضمن TABLES الفعلية أو الجداول الخاصة المُضافة)، وإلا كل الجداول (سلوك سابق)
    const requested = Array.isArray(req.body.tables) && req.body.tables.length
      ? req.body.tables.filter(t => TABLES.includes(t) || RESET_EXTRA_MODELS[t])
      : TABLES;

    const dateFrom = req.body.date_from || null; // 'YYYY-MM-DD'
    const dateTo   = req.body.date_to   || null;

    const counts = {};
    const skipped = [];
    let total = 0;

    for (const t of requested) {
      const dateField = RESET_DATE_FIELD[t] || null;
      let query = {};
      if (dateFrom || dateTo) {
        if (!dateField) { skipped.push(t); continue; } // لا يوجد حقل تاريخ لهذا الجدول، يُتجاوَز عند وجود فلترة زمنية
        query[dateField] = {};
        if (dateFrom) query[dateField].$gte = dateFrom;
        if (dateTo)   query[dateField].$lte = dateTo + 'T23:59:59.999Z'; // createdAt مخزَّن كطابع زمني كامل وليس تاريخاً فقط
      }
      const modelRef = RESET_EXTRA_MODELS[t] ? RESET_EXTRA_MODELS[t]() : models[t];
      const r = await modelRef.deleteMany(query);
      counts[t] = r.deletedCount || 0;
      total += r.deletedCount || 0;
    }

    let message = `تم حذف ${total} سجل من ${Object.keys(counts).length} جدول محدَّد. حسابات المستخدمين وصلاحياتهم لم تتأثر.`;
    if (skipped.length) message += ` (تم تجاوز ${skipped.length} جدول بلا حقل تاريخ مناسب بسبب تحديد فترة زمنية: ${skipped.join('، ')})`;

    res.json({ ok: true, message, counts, skipped });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// مهرجان الجامعات الأردنية للفن والثقافة — وحدة مستقلة (تسجيل المشاركات + قرارات اللجنة)
// ═══════════════════════════════════════════════════════════
const FestivalSettings = mongoose.model('festival_settings', new mongoose.Schema({}, { strict:false }));
const FestivalSubmission = mongoose.model('festival_submissions', new mongoose.Schema({}, { strict:false }));
const FEST_FIELDS = ['موسيقى','مسرح','رسم','تصوير','نحت','شعر','أخرى'];
const FEST_STATUSES = ['جديدة','قيد الدراسة','مقبولة','معتذر عنها'];
const festHits = {};   // ip -> [timestamps]
function festStr(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max); }
async function festGetSettings() {
  const d = await FestivalSettings.findOne({ key: 'main' });
  const g = k => d ? d.get(k) : undefined;
  return {
    title: g('title') || 'مهرجان الجامعات الأردنية للفن والثقافة',
    subtitle: g('subtitle') || 'استمارة تسجيل المشاركات',
    intro: g('intro') || '',
    logo: g('logo') || '',
    color: g('color') || '#0F5132',
    open_date: g('open_date') || '',
    close_date: g('close_date') || '',
    universities: g('universities') || [],
  };
}
function festState(s) {
  const today = ammanParts().date;
  if (!s.open_date || !s.close_date) return 'closed';
  if (today < s.open_date) return 'not_yet';
  if (today > s.close_date) return 'closed';
  return 'open';
}
function festCleanParts(arr, old) {
  const out = [];
  for (const p of (Array.isArray(arr) ? arr : []).slice(0, 20)) {
    const field = FEST_FIELDS.includes(p.field) ? p.field : null;
    if (!field) throw new Error('يرجى اختيار مجال لكل مشاركة');
    const title = festStr(p.title, 200);
    if (!title) throw new Error('يرجى كتابة عنوان لكل مشاركة');
    const other_text = festStr(p.other_text, 120);
    if (field === 'أخرى' && !other_text) throw new Error('يرجى كتابة نوع المشاركة عند اختيار "أخرى"');
    const sc = Math.round(Number(p.students_count));
    if (!(sc >= 1 && sc <= 500)) throw new Error('عدد الطلبة يجب أن يكون بين 1 و 500');
    const dur = Math.round(Number(p.duration_min));
    if (!(dur >= 1 && dur <= 600)) throw new Error('مدة المشاركة (بالدقائق) غير صحيحة');
    const prev = old && old.find(o => o.pid && o.pid === p.pid);
    out.push({
      pid: prev ? prev.pid : crypto.randomBytes(5).toString('hex'),
      field, other_text: field === 'أخرى' ? other_text : '',
      title, description: festStr(p.description, 1500),
      duration_min: dur, students_count: sc, tech_needs: festStr(p.tech_needs, 800),
      status: prev ? prev.status : 'جديدة', committee_note: prev ? (prev.committee_note || '') : '',
    });
  }
  if (!out.length) throw new Error('أضف مشاركة واحدة على الأقل');
  return out;
}
function festValidate(b, s) {
  const uni = festStr(b.university, 120);
  if (!uni || !s.universities.includes(uni)) throw new Error('يرجى اختيار الجامعة من القائمة');
  const c = b.contact || {};
  const contact = { name: festStr(c.name, 120), title: festStr(c.title, 120), phone: festStr(c.phone, 30), email: festStr(c.email, 160).toLowerCase() };
  if (!contact.name) throw new Error('يرجى كتابة اسم المسؤول عن التواصل');
  if (!contact.title) throw new Error('يرجى كتابة المسمى الوظيفي');
  if (!/^[0-9+\-\s()]{7,20}$/.test(contact.phone)) throw new Error('رقم الهاتف غير صحيح');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)) throw new Error('البريد الإلكتروني غير صحيح');
  return { university: uni, contact, notes: festStr(b.notes, 1500) };
}
function festSubView(d) {
  return { ref: d.get('ref'), university: d.get('university'), contact: d.get('contact'), participations: d.get('participations') || [], notes: d.get('notes') || '' };
}
async function festNextRef() {
  const last = await FestivalSubmission.findOne({}).sort({ seq: -1 });
  const seq = (last && last.get('seq') || 0) + 1;
  return { seq, ref: 'FEST-' + String(seq).padStart(4, '0') };
}

app.get('/api/public/festival/info', async (req, res) => {
  try {
    const s = await festGetSettings();
    res.json({ title: s.title, subtitle: s.subtitle, intro: s.intro, logo: s.logo, color: s.color, open_date: s.open_date, close_date: s.close_date, universities: s.universities, fields: FEST_FIELDS, state: festState(s) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/public/festival/submit', async (req, res) => {
  try {
    const ip = req.ip || 'x', now = Date.now();
    festHits[ip] = (festHits[ip] || []).filter(t => now - t < 3600000);
    if (festHits[ip].length >= 10) return res.status(429).json({ error: 'محاولات كثيرة، يرجى المحاولة لاحقاً' });
    const cap = publicCaptchas[req.body.captcha_token];
    if (!cap || now > cap.expires || Number(req.body.captcha_answer) !== cap.answer)
      return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[req.body.captcha_token];
    festHits[ip].push(now);
    const s = await festGetSettings();
    if (festState(s) !== 'open') return res.status(400).json({ error: 'باب التسجيل غير مفتوح حالياً' });
    const base = festValidate(req.body, s);
    const parts = festCleanParts(req.body.participations, null);
    const exist = await FestivalSubmission.findOne({ university: base.university });
    if (exist) return res.status(400).json({ error: 'تم تسجيل طلب لهذه الجامعة مسبقاً. استخدموا رابط التعديل الذي وصلكم بعد التسجيل (أو راسلونا عبر البريد المرسل إليكم).' });
    const { seq, ref } = await festNextRef();
    const token = crypto.randomBytes(16).toString('hex');
    await FestivalSubmission.create({ seq, ref, ...base, participations: parts, edit_token: token, created_at: new Date(), updated_at: new Date() });
    let emailed = false;
    try {
      const link = (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host') + '/festival.html?t=' + token;
      await sendBrevoEmail(base.contact.email, base.contact.name, 'تأكيد استلام طلب المشاركة — ' + s.title,
        `<div dir="rtl" style="font-family:Tahoma,Arial"><p>مرحباً ${base.contact.name}،</p><p>تم استلام طلب مشاركة <b>${base.university}</b> برقم مرجعي <b>${ref}</b> (${parts.length} مشاركة).</p><p>يمكنكم تعديل الطلب حتى إغلاق باب التسجيل عبر الرابط التالي (احتفظوا به):<br><a href="${link}">${link}</a></p><p>ستُعلمكم اللجنة بقرارها لاحقاً.</p></div>`);
      emailed = true;
    } catch (e) { /* البريد اختياري */ }
    res.json({ ok: true, ref, edit_token: token, emailed });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/public/festival/submission/:token', async (req, res) => {
  try {
    const d = await FestivalSubmission.findOne({ edit_token: festStr(req.params.token, 64) });
    if (!d) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const s = await festGetSettings();
    res.json({ ...festSubView(d), state: festState(s) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/public/festival/submission/:token', async (req, res) => {
  try {
    const d = await FestivalSubmission.findOne({ edit_token: festStr(req.params.token, 64) });
    if (!d) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const s = await festGetSettings();
    if (festState(s) !== 'open') return res.status(400).json({ error: 'انتهى باب التسجيل، لا يمكن التعديل' });
    const base = festValidate({ ...req.body, university: d.get('university') }, s);
    const parts = festCleanParts(req.body.participations, d.get('participations') || []);
    await FestivalSubmission.updateOne({ _id: d._id }, { $set: { contact: base.contact, notes: base.notes, participations: parts, updated_at: new Date() } });
    res.json({ ok: true, ref: d.get('ref') });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── الإدارة ──
app.get('/api/festival/settings', auth(['admin','editor']), async (req, res) => {
  try { const s = await festGetSettings(); res.json({ ...s, state: festState(s), fields: FEST_FIELDS }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/festival/settings', auth(['admin']), async (req, res) => {
  try {
    const b = req.body || {}, set = {};
    ['title','subtitle','intro'].forEach(k => { if (b[k] !== undefined) set[k] = festStr(b[k], k === 'intro' ? 2000 : 200); });
    if (b.color !== undefined) set.color = /^#[0-9a-fA-F]{6}$/.test(b.color) ? b.color : '#0F5132';
    ['open_date','close_date'].forEach(k => { if (b[k] !== undefined) { if (b[k] && !/^\d{4}-\d{2}-\d{2}$/.test(b[k])) throw new Error('تاريخ غير صحيح'); set[k] = b[k] || ''; } });
    if (b.logo !== undefined) { if (b.logo && (!/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(b.logo) || b.logo.length > 1500000)) throw new Error('الشعار غير صالح أو كبير الحجم (الحد 1MB)'); set.logo = b.logo || ''; }
    if (b.universities !== undefined) set.universities = [...new Set((Array.isArray(b.universities) ? b.universities : []).map(u => festStr(u, 120)).filter(Boolean))].slice(0, 200);
    if ((set.open_date || (await festGetSettings()).open_date) && set.close_date && set.open_date && set.close_date < set.open_date) throw new Error('تاريخ الإغلاق قبل تاريخ الفتح');
    await FestivalSettings.updateOne({ key: 'main' }, { $set: set }, { upsert: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/festival/submissions', auth(['admin','editor']), async (req, res) => {
  try {
    const docs = await FestivalSubmission.find({}).sort({ seq: 1 });
    res.json(docs.map(d => ({ id: String(d._id), ...festSubView(d), edit_token: d.get('edit_token'), created_at: d.get('created_at'), updated_at: d.get('updated_at') })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/festival/decision', auth(['admin','editor']), async (req, res) => {
  try {
    const { id, pid, status, committee_note } = req.body || {};
    if (!FEST_STATUSES.includes(status)) return res.status(400).json({ error: 'حالة غير صحيحة' });
    const d = await FestivalSubmission.findById(id);
    if (!d) return res.status(404).json({ error: 'غير موجود' });
    const parts = (d.get('participations') || []).map(p => ({ ...(p.toObject ? p.toObject() : p) }));
    const p = parts.find(x => x.pid === pid);
    if (!p) return res.status(404).json({ error: 'المشاركة غير موجودة' });
    p.status = status; p.committee_note = festStr(committee_note, 600);
    await FestivalSubmission.updateOne({ _id: d._id }, { $set: { participations: parts } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/festival/delete', auth(['admin']), async (req, res) => {
  try { await FestivalSubmission.deleteOne({ _id: req.body.id }); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// المعاملات والمراسلات الرسمية (سرّية: للمدير فقط)
// ═══════════════════════════════════════════════════════════
const Corr = mongoose.model('correspondences', new mongoose.Schema({}, { strict:false }));
const CORR_STATUSES = ['جديدة','قيد الإجراء','بانتظار رد','محوّلة','منجزة'];
const CORR_ACTION_TYPES = ['كتاب صادر','إنجاز مهمة','تحويل لجهة','حفظ للعلم'];
const CORR_PRIORITIES = ['عادي','مهم','عاجل'];
const CORR_CATS = ['للإجراء','للمتابعة','للعلم','للتعميم'];
const corrStr = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);
const corrDate = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : '');
function corrView(d) {
  const o = d.toObject ? d.toObject() : d;
  const today = ammanParts().date;
  const rec = o.received_at ? ammanParts(new Date(o.received_at)).date : '';
  const end = o.status === 'منجزة' && o.completed_at ? ammanParts(new Date(o.completed_at)).date : today;
  const age = rec ? Math.max(0, Math.round((Date.parse(end) - Date.parse(rec)) / 86400000)) : 0;
  const open = o.status !== 'منجزة';
  return { ...o, id: String(o._id), _id: undefined, __v: undefined, received_date: rec, age_days: age, overdue: !!(open && o.due_date && o.due_date < today) };
}
function corrClean(b) {
  const out = {};
  if (b.book_no !== undefined) out.book_no = corrStr(b.book_no, 60);
  if (b.book_date !== undefined) out.book_date = corrDate(b.book_date);
  if (b.source !== undefined) out.source = corrStr(b.source, 160);
  if (b.sent_to !== undefined) out.sent_to = corrStr(b.sent_to, 160);
  if (b.subject !== undefined) out.subject = corrStr(b.subject, 400);
  if (b.summary !== undefined) out.summary = corrStr(b.summary, 3000);
  if (b.category !== undefined) out.category = CORR_CATS.includes(b.category) ? b.category : 'للإجراء';
  if (b.priority !== undefined) out.priority = CORR_PRIORITIES.includes(b.priority) ? b.priority : 'عادي';
  if (b.due_date !== undefined) out.due_date = corrDate(b.due_date);
  if (b.received_at !== undefined) { const t = new Date(b.received_at); if (!isNaN(t)) out.received_at = t.toISOString(); }
  if (b.notes !== undefined) out.notes = corrStr(b.notes, 3000);
  return out;
}
app.get('/api/corr', auth(['admin']), async (req, res) => {
  try {
    const q = {};
    const st = req.query.status;
    if (st === 'open') q.status = { $ne: 'منجزة' }; else if (CORR_STATUSES.includes(st)) q.status = st;
    if (CORR_PRIORITIES.includes(req.query.priority)) q.priority = req.query.priority;
    if (req.query.source) q.source = String(req.query.source);
    const docs = await Corr.find(q).sort({ received_at: -1 });
    let rows = docs.map(corrView);
    const from = corrDate(req.query.from), to = corrDate(req.query.to);
    if (from) rows = rows.filter(r => r.received_date >= from);
    if (to) rows = rows.filter(r => r.received_date <= to);
    if (req.query.overdue === '1') rows = rows.filter(r => r.overdue);
    const s = corrStr(req.query.q, 80).toLowerCase();
    if (s) rows = rows.filter(r => [r.book_no, r.subject, r.source, r.sent_to, r.summary, r.in_no].some(x => String(x || '').toLowerCase().includes(s)));
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/corr/stats', auth(['admin']), async (req, res) => {
  try {
    const rows = (await Corr.find({})).map(corrView);
    res.json({ total: rows.length, pending: rows.filter(r => r.status !== 'منجزة').length, done: rows.filter(r => r.status === 'منجزة').length, overdue: rows.filter(r => r.overdue).length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/corr/sources', auth(['admin']), async (req, res) => {
  try { res.json((await Corr.distinct('source')).filter(Boolean).sort()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/corr/report', auth(['admin']), async (req, res) => {
  try {
    const m = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : ammanParts().date.slice(0, 7);
    const all = (await Corr.find({})).map(corrView);
    const received = all.filter(r => r.received_date.slice(0, 7) === m);
    const doneIn = all.filter(r => r.status === 'منجزة' && r.completed_at && ammanParts(new Date(r.completed_at)).date.slice(0, 7) === m);
    const open = all.filter(r => r.status !== 'منجزة' && r.received_date.slice(0, 7) <= m);
    const avg = doneIn.length ? Math.round(doneIn.reduce((n, r) => n + r.age_days, 0) / doneIn.length * 10) / 10 : 0;
    const bySource = {}; received.forEach(r => { const k = r.source || '—'; bySource[k] = (bySource[k] || 0) + 1; });
    res.json({ month: m, received: received.length, done: doneIn.length, open: open.length, overdue: all.filter(r => r.overdue).length, avg_days: avg,
      by_source: Object.entries(bySource).sort((a, b) => b[1] - a[1]).map(([source, count]) => ({ source, count })), received_rows: received.reverse(), open_rows: open });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/corr', auth(['admin']), async (req, res) => {
  try {
    const d = corrClean(req.body || {});
    if (!d.subject) return res.status(400).json({ error: 'يرجى كتابة موضوع المعاملة' });
    if (!d.source) return res.status(400).json({ error: 'يرجى كتابة الجهة الصادر عنها الكتاب' });
    if (!d.received_at) d.received_at = new Date().toISOString();
    const year = ammanParts(new Date(d.received_at)).date.slice(0, 4);
    const last = await Corr.findOne({ year }).sort({ seq: -1 });
    const seq = (last && last.get('seq') || 0) + 1;
    const doc = await Corr.create({ category: 'للإجراء', priority: 'عادي', ...d, year, seq, in_no: year + '/' + String(seq).padStart(4, '0'), status: 'جديدة', actions: [], history: [{ at: new Date().toISOString(), status: 'جديدة', note: 'تسجيل المعاملة', by: req.user.fullName || req.user.username }], created_at: new Date().toISOString() });
    res.json({ ok: true, id: String(doc._id), in_no: doc.get('in_no') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/corr/:id', auth(['admin']), async (req, res) => {
  try {
    const d = corrClean(req.body || {});
    if (d.subject === '' || d.source === '') return res.status(400).json({ error: 'الموضوع والجهة مطلوبان' });
    await Corr.updateOne({ _id: req.params.id }, { $set: d });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/corr/:id/status', auth(['admin']), async (req, res) => {
  try {
    const status = req.body.status;
    if (!CORR_STATUSES.includes(status)) return res.status(400).json({ error: 'حالة غير صحيحة' });
    const doc = await Corr.findById(req.params.id); if (!doc) return res.status(404).json({ error: 'غير موجودة' });
    const now = new Date().toISOString();
    const hist = (doc.get('history') || []).map(h => (h.toObject ? h.toObject() : h));
    hist.push({ at: now, status, note: corrStr(req.body.note, 400), by: req.user.fullName || req.user.username });
    const set = { status, history: hist, completed_at: status === 'منجزة' ? now : '' };
    await Corr.updateOne({ _id: doc._id }, { $set: set });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
function corrActText(a) {
  return a.type + (a.out_no ? ' رقم ' + a.out_no + (a.out_date ? ' بتاريخ ' + a.out_date : '') : '') + (a.to ? ' إلى ' + a.to : '') + (a.text ? ' — ' + a.text : '') + (a.date ? ' (' + a.date + ')' : '');
}
async function corrActions(id, fn, user) {
  const doc = await Corr.findById(id); if (!doc) throw new Error('غير موجودة');
  const acts = (doc.get('actions') || []).map(a => (a.toObject ? a.toObject() : a));
  const log = fn(acts);   // قد تُرجع الدالة وصفاً لسطر يُضاف إلى سجل الحالة
  const set = { actions: acts };
  if (log) {
    const hist = (doc.get('history') || []).map(h => (h.toObject ? h.toObject() : h));
    hist.push({ at: new Date().toISOString(), status: doc.get('status'), kind: 'action', note: log, by: user });
    set.history = hist;
  }
  await Corr.updateOne({ _id: doc._id }, { $set: set });
}
function corrAct(b, old) {
  return { aid: old ? old.aid : crypto.randomBytes(4).toString('hex'),
    type: CORR_ACTION_TYPES.includes(b.type) ? b.type : 'إنجاز مهمة', text: corrStr(b.text, 800), out_no: corrStr(b.out_no, 60), out_date: corrDate(b.out_date),
    to: corrStr(b.to, 160), date: corrDate(b.date) || ammanParts().date, done: b.done === undefined ? (old ? !!old.done : false) : !!b.done };
}
app.post('/api/corr/:id/action', auth(['admin']), async (req, res) => {
  try { await corrActions(req.params.id, a => { if (a.length >= 50) throw new Error('عدد الإجراءات كبير'); const x = corrAct(req.body || {}); a.push(x); return 'إجراء مضاف: ' + corrActText(x); }, req.user.fullName || req.user.username); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/corr/:id/action/update', auth(['admin']), async (req, res) => {
  try { await corrActions(req.params.id, a => { const i = a.findIndex(x => x.aid === req.body.aid); if (i < 0) throw new Error('الإجراء غير موجود'); const was = a[i].done, before = corrActText(a[i]); a[i] = corrAct({ ...a[i], ...req.body }, a[i]); if (was !== a[i].done) return (a[i].done ? 'إنجاز الإجراء: ' : 'إعادة فتح الإجراء: ') + corrActText(a[i]); const after = corrActText(a[i]); return after !== before ? 'تعديل إجراء: ' + after : null; }, req.user.fullName || req.user.username); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/corr/:id/action/delete', auth(['admin']), async (req, res) => {
  try { await corrActions(req.params.id, a => { const i = a.findIndex(x => x.aid === req.body.aid); if (i < 0) return null; const x = a.splice(i, 1)[0]; return 'حذف إجراء: ' + corrActText(x); }, req.user.fullName || req.user.username); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/corr/:id/history/delete', auth(['admin']), async (req, res) => {
  try {
    const doc = await Corr.findById(req.params.id); if (!doc) return res.status(404).json({ error: 'غير موجودة' });
    const hist = (doc.get('history') || []).map(h => (h.toObject ? h.toObject() : h));
    const i = Number(req.body.index);
    if (!Number.isInteger(i) || i < 1 || i >= hist.length) return res.status(400).json({ error: 'سطر غير صالح' });
    hist.splice(i, 1);
    await Corr.updateOne({ _id: doc._id }, { $set: { history: hist } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/corr/:id/delete', auth(['admin']), async (req, res) => {
  try { await Corr.deleteOne({ _id: req.params.id }); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// البرنامج الرمضاني — استقبال مقترحات الكليات (صفحة عامة) + قرارات + تحويل المعتمد إلى «طلب إقامة نشاط»
// ═══════════════════════════════════════════════════════════
const RamSettings = mongoose.model('ramadan_settings', new mongoose.Schema({}, { strict:false }));
const RamSubmission = mongoose.model('ramadan_submissions', new mongoose.Schema({}, { strict:false }));
const RAM_TYPES = ['ندوة / حوار فكري أو توعوي','مسابقة','مبادرة طلابية','ورشة تطبيقية','أخرى'];
const RAM_TYPE_MAP = { 'ندوة / حوار فكري أو توعوي':'جلسة', 'مسابقة':'مسابقة', 'مبادرة طلابية':'مبادرة', 'ورشة تطبيقية':'ورشة', 'أخرى':'أخرى' };
const RAM_STATUSES = ['جديد','قيد الدراسة','معتمد','معتذر عنه'];
const ramHits = {};
async function ramGetSettings() {
  const d = await RamSettings.findOne({ key: 'main' });
  const g = k => d ? d.get(k) : undefined;
  return { title: g('title') || 'البرنامج الرمضاني — مقترحات الكليات', subtitle: g('subtitle') || 'نموذج ترشيح الأنشطة والفعاليات',
    intro: g('intro') || '', logo: g('logo') || '', color: g('color') || '#0F5132',
    open_date: g('open_date') || '', close_date: g('close_date') || '', colleges: g('colleges') || [] };
}
function ramState(s) {
  const t = ammanParts().date;
  if (!s.open_date || !s.close_date) return 'closed';
  return t < s.open_date ? 'not_yet' : (t > s.close_date ? 'closed' : 'open');
}
function ramProps(arr, old) {
  const out = [];
  for (const p of (Array.isArray(arr) ? arr : []).slice(0, 20)) {
    const type = RAM_TYPES.includes(p.type) ? p.type : null;
    if (!type) throw new Error('يرجى اختيار نوع كل مقترح');
    const title = festStr(p.title, 200); if (!title) throw new Error('يرجى كتابة عنوان لكل مقترح');
    const other_text = festStr(p.other_text, 120);
    if (type === 'أخرى' && !other_text) throw new Error('يرجى كتابة نوع المقترح عند اختيار "أخرى"');
    const cnt = p.expected_count === '' || p.expected_count == null ? 0 : Math.round(Number(p.expected_count));
    if (!(cnt >= 0 && cnt <= 5000)) throw new Error('العدد المتوقع غير صحيح');
    const sd = /^\d{4}-\d{2}-\d{2}$/.test(p.suggested_date || '') ? p.suggested_date : '';
    const prev = old && old.find(o => o.pid && o.pid === p.pid);
    out.push({ pid: prev ? prev.pid : crypto.randomBytes(5).toString('hex'), type, other_text: type === 'أخرى' ? other_text : '', title,
      description: festStr(p.description, 1500), audience: festStr(p.audience, 200), expected_count: cnt, suggested_date: sd,
      place: festStr(p.place, 200), needs: festStr(p.needs, 800),
      status: prev ? prev.status : 'جديد', committee_note: prev ? (prev.committee_note || '') : '', request_ref: prev ? (prev.request_ref || '') : '' });
  }
  if (!out.length) throw new Error('أضف مقترحاً واحداً على الأقل');
  return out;
}
function ramBase(b, s, fixedSource) {
  let source = fixedSource, other = false;
  if (!source) {
    source = festStr(b.source, 160);
    if (b.source_other) { source = festStr(b.source_other, 160); other = true; }
    else if (!s.colleges.includes(source)) throw new Error('يرجى اختيار الكلية من القائمة');
    if (!source) throw new Error('يرجى تحديد الجهة');
  }
  const c = b.contact || {};
  const contact = { name: festStr(c.name, 120), title: festStr(c.title, 120), phone: festStr(c.phone, 30), email: festStr(c.email, 160).toLowerCase() };
  if (!contact.name) throw new Error('يرجى كتابة اسم ضابط الارتباط');
  if (!/^[0-9+\-\s()]{7,20}$/.test(contact.phone)) throw new Error('رقم الهاتف غير صحيح');
  if (contact.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)) throw new Error('البريد الإلكتروني غير صحيح');
  return { source, is_other: other, contact, notes: festStr(b.notes, 1500) };
}
app.get('/api/public/ramadan/info', async (req, res) => {
  try { const s = await ramGetSettings(); res.json({ ...s, types: RAM_TYPES, state: ramState(s) }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/public/ramadan/submit', async (req, res) => {
  try {
    const ip = req.ip || 'x', now = Date.now();
    ramHits[ip] = (ramHits[ip] || []).filter(t => now - t < 3600000);
    if (ramHits[ip].length >= 15) return res.status(429).json({ error: 'محاولات كثيرة، يرجى المحاولة لاحقاً' });
    const cap = publicCaptchas[req.body.captcha_token];
    if (!cap || now > cap.expires || Number(req.body.captcha_answer) !== cap.answer) return res.status(400).json({ error: 'إجابة التحقق غير صحيحة، يرجى المحاولة من جديد' });
    delete publicCaptchas[req.body.captcha_token]; ramHits[ip].push(now);
    const s = await ramGetSettings();
    if (ramState(s) !== 'open') return res.status(400).json({ error: 'باب استقبال المقترحات غير مفتوح حالياً' });
    const base = ramBase(req.body, s), props = ramProps(req.body.proposals, null);
    const last = await RamSubmission.findOne({}).sort({ seq: -1 });
    const seq = (last && last.get('seq') || 0) + 1, ref = 'RAM-' + String(seq).padStart(4, '0'), token = crypto.randomBytes(16).toString('hex');
    await RamSubmission.create({ seq, ref, ...base, proposals: props, edit_token: token, created_at: new Date(), updated_at: new Date() });
    let emailed = false;
    if (base.contact.email) try {
      const link = (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host') + '/ramadan.html?t=' + token;
      await sendBrevoEmail(base.contact.email, base.contact.name, 'تأكيد استلام مقترحات البرنامج الرمضاني',
        `<div dir="rtl" style="font-family:Tahoma,Arial"><p>مرحباً ${base.contact.name}،</p><p>تم استلام مقترحات <b>${base.source}</b> برقم مرجعي <b>${ref}</b> (${props.length} مقترح).</p><p>يمكنكم تعديلها حتى إغلاق الباب عبر الرابط:<br><a href="${link}">${link}</a></p></div>`);
      emailed = true;
    } catch (e) {}
    res.json({ ok: true, ref, edit_token: token, emailed });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/public/ramadan/submission/:token', async (req, res) => {
  try {
    const d = await RamSubmission.findOne({ edit_token: festStr(req.params.token, 64) });
    if (!d) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const s = await ramGetSettings();
    res.json({ ref: d.get('ref'), source: d.get('source'), contact: d.get('contact'), proposals: d.get('proposals') || [], notes: d.get('notes') || '', state: ramState(s) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/public/ramadan/submission/:token', async (req, res) => {
  try {
    const d = await RamSubmission.findOne({ edit_token: festStr(req.params.token, 64) });
    if (!d) return res.status(404).json({ error: 'الرابط غير صحيح' });
    const s = await ramGetSettings();
    if (ramState(s) !== 'open') return res.status(400).json({ error: 'انتهى باب التسجيل، لا يمكن التعديل' });
    const base = ramBase(req.body, s, d.get('source')), props = ramProps(req.body.proposals, d.get('proposals') || []);
    await RamSubmission.updateOne({ _id: d._id }, { $set: { contact: base.contact, notes: base.notes, proposals: props, updated_at: new Date() } });
    res.json({ ok: true, ref: d.get('ref') });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/ramadan/settings', auth(['admin','editor']), async (req, res) => {
  try { const s = await ramGetSettings(); res.json({ ...s, state: ramState(s) }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/ramadan/settings', auth(['admin']), async (req, res) => {
  try {
    const b = req.body || {}, set = {};
    ['title','subtitle','intro'].forEach(k => { if (b[k] !== undefined) set[k] = festStr(b[k], k === 'intro' ? 2000 : 200); });
    if (b.color !== undefined) set.color = /^#[0-9a-fA-F]{6}$/.test(b.color) ? b.color : '#0F5132';
    ['open_date','close_date'].forEach(k => { if (b[k] !== undefined) { if (b[k] && !/^\d{4}-\d{2}-\d{2}$/.test(b[k])) throw new Error('تاريخ غير صحيح'); set[k] = b[k] || ''; } });
    if (set.open_date && set.close_date && set.close_date < set.open_date) throw new Error('تاريخ الإغلاق قبل تاريخ الفتح');
    if (b.logo !== undefined) { if (b.logo && (!/^data:image\/(png|jpeg|webp);base64,/.test(b.logo) || b.logo.length > 1500000)) throw new Error('الشعار غير صالح أو كبير الحجم'); set.logo = b.logo || ''; }
    if (b.colleges !== undefined) set.colleges = [...new Set((Array.isArray(b.colleges) ? b.colleges : []).map(u => festStr(u, 120)).filter(Boolean))].slice(0, 200);
    await RamSettings.updateOne({ key: 'main' }, { $set: set }, { upsert: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/ramadan/submissions', auth(['admin','editor']), async (req, res) => {
  try {
    const docs = await RamSubmission.find({}).sort({ seq: 1 });
    res.json(docs.map(d => ({ id: String(d._id), ref: d.get('ref'), source: d.get('source'), is_other: !!d.get('is_other'), contact: d.get('contact'), proposals: d.get('proposals') || [], notes: d.get('notes') || '', edit_token: d.get('edit_token'), created_at: d.get('created_at') })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
async function ramUpdateProp(id, pid, fn) {
  const d = await RamSubmission.findById(id); if (!d) throw new Error('غير موجود');
  const props = (d.get('proposals') || []).map(p => ({ ...(p.toObject ? p.toObject() : p) }));
  const p = props.find(x => x.pid === pid); if (!p) throw new Error('المقترح غير موجود');
  const extra = await fn(p, d);
  await RamSubmission.updateOne({ _id: d._id }, { $set: { proposals: props } });
  return extra;
}
app.post('/api/ramadan/decision', auth(['admin','editor']), async (req, res) => {
  try {
    const { id, pid, status, committee_note } = req.body || {};
    if (!RAM_STATUSES.includes(status)) return res.status(400).json({ error: 'حالة غير صحيحة' });
    await ramUpdateProp(id, pid, p => { p.status = status; p.committee_note = festStr(committee_note, 600); });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/ramadan/convert', auth(['admin','editor']), async (req, res) => {
  try {
    const { id, pid } = req.body || {};
    const ref = await ramUpdateProp(id, pid, async (p, d) => {
      if (p.request_ref) throw new Error('تم تحويل هذا المقترح مسبقاً (' + p.request_ref + ')');
      const c = d.get('contact') || {};
      const ref_code = genRefCode();
      await models['activity_requests'].create({
        ref_code, status: 'pending', submitted_via: 'ramadan_program', created_by: req.user.username,
        type: RAM_TYPE_MAP[p.type] || 'أخرى', title: p.title, description: p.description || '', audience: p.audience || '',
        organizer: 'دائرة النشاطات الثقافية والحزبية', student_name: c.name || '', phone: c.phone || '', college: d.get('is_other') ? '' : d.get('source'),
        submit_date: ammanParts().date, activity_date: p.suggested_date || '', location: p.place || '', svc_other: p.needs || '',
        supervisor: c.name || '', sup_phone: c.phone || '', ext_name: d.get('is_other') ? d.get('source') : '',
        guests: 'البرنامج الرمضاني — ' + d.get('source') + ' (' + d.get('ref') + ')',
      });
      p.request_ref = ref_code; if (p.status !== 'معتمد') p.status = 'معتمد';
      return ref_code;
    });
    res.json({ ok: true, ref_code: ref });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/ramadan/delete', auth(['admin']), async (req, res) => {
  try { await RamSubmission.deleteOne({ _id: req.body.id }); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('\n  ══════════════════════════════════════════');
  console.log('  الجامعة الأردنية — عمادة شؤون الطلبة');
  console.log('  النظام الموحد المتكامل');
  console.log('  ══════════════════════════════════════════');
  console.log(`  الرابط: http://localhost:${PORT}`);
  console.log('  ══════════════════════════════════════════\n');
});

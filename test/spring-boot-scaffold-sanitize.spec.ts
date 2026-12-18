import { sanitizeJavaSource } from '../src/modules/conversions/application/spring-boot-scaffold';

// The converter now writes these itself (88 conditions under OCCURS, FD records of a program
// without WORKING-STORAGE groups, group-level COMP/COMP-3): the bundle must not change a class
// because of its name. These classes used to get methods or inner classes injected by name,
// which hid the gaps and only worked for one program name (a renamed copy failed to build).
describe('sanitizeJavaSource', () => {
  const sources: Record<string, string> = {
    CocrdlicTasklet: `package jp.co.alsm.batch.jobs.cocrdlic;

public class CocrdlicTasklet {
\tpublic boolean getSelectOk(int idx1) {
\t\treturn Compare.eq(model.getWsMiscStorage().getWsEditSelect(idx1),"S");
\t}
}`,
    Cbstm03aModel: `package jp.co.alsm.batch.jobs.cbstm03a;

public class Cbstm03aModel {
\tprivate CompVariables compVariables;
\tpublic Cbstm03aModel() {
\t\tcompVariables = new CompVariables();
\t}
}`,
    AcctviewModel: `package jp.co.alsm.batch.jobs.acctview;

public class AcctviewModel {
\tprivate String wsChoice;
}`,
    LoadacctModel: `package jp.co.alsm.batch.jobs.loadacct;

public class LoadacctModel {
\tprivate String rawRec;
}`,
  };

  it.each(Object.keys(sources))('leaves %s as the converter wrote it', (name) => {
    expect(sanitizeJavaSource(sources[name])).toBe(sources[name]);
  });
});

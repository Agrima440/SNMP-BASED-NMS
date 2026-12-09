"""Validate an uploaded SMI module and resolve imports against supplied modules."""
import json
import sys

from pysmi.codegen import JsonCodeGen
from pysmi.compiler import MibCompiler
from pysmi.parser import SmiStarParser
from pysmi.reader import CallbackReader
from pysmi.searcher import StubSearcher
from pysmi.writer import CallbackWriter


def main():
    request = json.load(sys.stdin)
    sources = request.get('sources', {})
    module_name = request['module_name']
    compiled = {}
    compiler = MibCompiler(SmiStarParser(), JsonCodeGen(), CallbackWriter(lambda module, data, _ctx: compiled.update({module: data})))
    compiler.addSources(CallbackReader(lambda module, _context: sources.get(module)))
    compiler.addSearchers(StubSearcher(*JsonCodeGen.baseMibs))
    results = compiler.compile(module_name)
    normalized = {name: str(status) for name, status in results.items()}
    result = normalized.get(module_name, 'missing')
    if result not in {'compiled', 'borrowed', 'untouched'}:
        print(json.dumps({'valid': False, 'module_name': module_name, 'statuses': normalized,
                          'error': f'MIB compilation failed: {result}'}))
        return 1
    oid_definitions = []
    try:
        generated = json.loads(compiled.get(module_name, '{}'))
        for symbol, definition in generated.items():
            if not isinstance(definition, dict) or not isinstance(definition.get('oid'), str):
                continue
            syntax = definition.get('syntax')
            oid_definitions.append({'name': definition.get('name') or symbol, 'oid': definition['oid'],
                'object_class': definition.get('class'), 'data_type': syntax.get('type') if isinstance(syntax, dict) else None,
                'access': definition.get('maxaccess'), 'status': definition.get('status'),
                'units': definition.get('units'), 'description': definition.get('description')})
    except (TypeError, ValueError):
        oid_definitions = []
    print(json.dumps({'valid': True, 'module_name': module_name, 'statuses': normalized,
                      'oid_definitions': oid_definitions,
                      'resolved_dependencies': sorted(name for name in normalized if name != module_name)}))
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({'valid': False, 'error': str(error)[:500]}))
        raise SystemExit(1)
